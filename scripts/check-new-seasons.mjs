// ============================================================
// check-new-seasons.mjs — scheduled new-season checker
// ============================================================
// Runs daily from .github/workflows/check-new-seasons.yml (and can be run
// by hand with `node scripts/check-new-seasons.mjs` given the env vars).
//
// What it does, once per run:
//   1. Pulls every show anyone has in Currently Watching or My List
//      (My List includes the "Waiting for New Season" subset).
//   2. For each DISTINCT tmdb_id, asks TMDB:
//        - how many seasons have actually aired (air_date present and in the
//          past — never counts a season TMDB created when it was announced)
//        - whether a not-yet-aired season has a confirmed premiere date
//          (tmdb.next_episode_to_air only)
//   3. Upserts the aired count into tracked_seasons (one shared row per show).
//   4. Per user's copy of the show:
//        - confirmed premiere date for a season they haven't seen ->
//          'season_upcoming' notification ("Season 3 premieres Nov 9"),
//          no card badge (it isn't out yet)
//        - no stored number_of_seasons -> set the baseline, do NOT notify
//        - aired count went up -> set new_season_available = true and insert
//          a 'new_season' notification ("Season 3 is out")
//        - otherwise -> nothing
//
// A user can get both notifications for one season: the dated heads-up
// ~2-3 weeks out, then the "it's out" on air day.
//
// Also: new-episode alerts for weekly shows on Currently Watching. The
// morning after an episode airs (Paramount+ posts CBS shows the next day;
// HBO's Sunday-night episodes are there by Monday morning) -> one
// 'new_episode' notification per user per day, combining their shows.
// Skips season premieres and whole-season drops (the new-season alert
// covers those).
//
// Zero dependencies: Node 20+ global fetch, Supabase REST, TMDB REST.
// The dedup unique index on notifications means re-running is always safe.
// ============================================================

const SUPABASE_URL = need('SUPABASE_URL');
const SERVICE_KEY = need('SUPABASE_SERVICE_ROLE_KEY');
const TMDB_KEY = need('TMDB_API_KEY');
const PUSH_URL = process.env.PUSH_URL || 'https://showuproom.com/api/push';

const REST = `${SUPABASE_URL}/rest/v1`;
const SB_HEADERS = {
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
  'Content-Type': 'application/json',
};

function need(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing required env var: ${name}`);
    process.exit(1);
  }
  return v;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- released-season count: the one definition used everywhere -------------
// A season counts only if it has a real air date that has already passed.
// season_number 0 is TMDB's "Specials" bucket and never counts.
function releasedSeasons(tmdb) {
  const today = new Date();
  return (tmdb.seasons || [])
    .filter((s) => s.season_number > 0 && s.air_date && new Date(s.air_date) <= today)
    .sort((a, b) => new Date(a.air_date) - new Date(b.air_date));
}

// --- upcoming season: a confirmed premiere date for a season not yet aired -
// Uses ONLY tmdb.next_episode_to_air, TMDB's "this is genuinely scheduled
// next" field. Far-out dates in tmdb.seasons[] are routinely placeholders or
// shift around, so they're deliberately ignored -- we'd rather give ~2-3
// weeks of reliable notice than a month of maybe-wrong notice.
function upcomingSeason(tmdb, releasedCount) {
  const nx = tmdb.next_episode_to_air;
  if (!nx || !nx.air_date) return null;
  if (nx.season_number == null || nx.season_number <= releasedCount) return null;
  if (new Date(nx.air_date) <= new Date()) return null;
  return { season_number: nx.season_number, air_date: nx.air_date };
}

// The latest episode, if it aired in the last 3 days (US date, as TMDB
// lists it) and is a weekly follow-up episode rather than a premiere or a
// binge drop. 3 days, not just yesterday: GitHub's daily timer runs hours
// late and sometimes skips a whole day (Tracker S4 E9, aired 2026-12-06,
// was missed because no run happened on 12-07). Repeats are prevented by
// alreadyAlerted() below, not by the window.
const EP_LOOKBACK_DAYS = 3;
function recentEpisode(tmdb) {
  const ep = tmdb.last_episode_to_air;
  if (!ep || !ep.air_date || ep.episode_number <= 1) return null;
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  if (ep.air_date > day(1) || ep.air_date < day(EP_LOOKBACK_DAYS)) return null;
  const season = (tmdb.seasons || []).find((x) => x.season_number === ep.season_number);
  if (season && season.air_date === ep.air_date) return null; // whole season out at once
  return { season_number: ep.season_number, episode_number: ep.episode_number, air_date: ep.air_date };
}

function fmtDate(iso) {
  const d = new Date(iso + 'T00:00:00Z');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

async function sbGet(path) {
  const res = await fetch(`${REST}/${path}`, { headers: SB_HEADERS });
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status} ${await res.text()}`);
  return res.json();
}

async function sbPatch(path, body) {
  const res = await fetch(`${REST}/${path}`, {
    method: 'PATCH',
    headers: SB_HEADERS,
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`PATCH ${path} -> ${res.status} ${await res.text()}`);
}

async function sbUpsert(path, body, { ignoreDuplicates = false, onConflict = null } = {}) {
  // PostgREST resolves ON CONFLICT against the primary key unless on_conflict
  // names the columns of the constraint to dedup on. notifications has a uuid
  // PK, so without this the ignore-duplicates preference does nothing and a
  // repeat insert hits notifications_dedup_idx with a 409.
  const url = onConflict
    ? `${REST}/${path}${path.includes('?') ? '&' : '?'}on_conflict=${onConflict}`
    : `${REST}/${path}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      ...SB_HEADERS,
      Prefer: ignoreDuplicates
        ? 'resolution=ignore-duplicates,return=minimal'
        : 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`POST ${path} -> ${res.status} ${await res.text()}`);
}

async function fetchTmdb(tmdbId) {
  const res = await fetch(
    `https://api.themoviedb.org/3/tv/${tmdbId}?api_key=${TMDB_KEY}`
  );
  if (res.status === 404) return null; // dead / bad id — skip quietly
  if (!res.ok) throw new Error(`TMDB ${tmdbId} -> ${res.status}`);
  return res.json();
}

async function main() {
  const startedAt = new Date();
  console.log(`[new-seasons] run start ${startedAt.toISOString()}`);

  // 1. Candidate shows: everything in Currently Watching or My List, with a
  //    tmdb_id. (My List = status 'watchlist', which includes the "Waiting
  //    for New Season" subset.) media_type = 'tv' only -- a documentary
  //    film's tmdb_id is a TMDB *movie* id and would resolve to an
  //    unrelated show (or 404) against /tv.
  //    Binged ('watched') shows are fetched too, but ONLY so the shared
  //    registry knows their air dates (Hot Right Now's "is it current?"
  //    test) -- they're skipped in step 4, so no notifications for them.
  const shows = await sbGet(
    'shows?select=id,user_id,title,tmdb_id,status,number_of_seasons,new_season_available' +
      '&tmdb_id=not.is.null' +
      '&status=in.(watching,watchlist,watched)' +
      '&media_type=eq.tv'
  );
  console.log(`[new-seasons] ${shows.length} candidate show rows`);

  // 2. Existing registry, so we can tell a real change from a no-op.
  const registryRows = await sbGet('tracked_seasons?select=tmdb_id,released_season_count');
  const registry = new Map(registryRows.map((r) => [r.tmdb_id, r.released_season_count]));

  // 2b. Users who turned "New season alerts" off (Settings > Notifications).
  //     No row = on, so we only collect the explicit false. A muted user
  //     still gets the passive card badge (new_season_available) -- just no
  //     notification row / push.
  const prefRows = await sbGet('notification_prefs?select=user_id,new_season&new_season=is.false');
  const mutedNewSeason = new Set(prefRows.map((r) => r.user_id));
  if (mutedNewSeason.size) console.log(`[new-seasons] ${mutedNewSeason.size} user(s) muted new-season alerts`);
  const epPrefRows = await sbGet('notification_prefs?select=user_id&new_episode=is.false');
  const mutedNewEpisode = new Set(epPrefRows.map((r) => r.user_id));
  const newEpisodes = new Map(); // user_id -> [{ show, ep }]

  // Group candidate rows by tmdb_id.
  const byTmdb = new Map();
  for (const s of shows) {
    if (!byTmdb.has(s.tmdb_id)) byTmdb.set(s.tmdb_id, []);
    byTmdb.get(s.tmdb_id).push(s);
  }
  const tmdbIds = [...byTmdb.keys()];
  console.log(`[new-seasons] ${tmdbIds.length} distinct shows to check`);

  let checked = 0,
    baselined = 0,
    notified = 0,
    headsups = 0,
    muted = 0,
    skipped = 0,
    errors = 0;

  for (const tmdbId of tmdbIds) {
    let tmdb;
    try {
      tmdb = await fetchTmdb(tmdbId);
    } catch (e) {
      console.error(`[new-seasons] TMDB error for ${tmdbId}: ${e.message}`);
      errors++;
      await sleep(300);
      continue;
    }
    if (!tmdb) {
      skipped++;
      continue;
    }

    const released = releasedSeasons(tmdb);
    const count = released.length;
    const latest = released[released.length - 1];
    const upcoming = upcomingSeason(tmdb, count);
    const newEp = recentEpisode(tmdb);
    checked++;

    // 3. Upsert the shared registry row.
    const prevCount = registry.get(tmdbId);
    const changed = prevCount == null || count !== prevCount;
    try {
      await sbUpsert('tracked_seasons', {
        tmdb_id: tmdbId,
        title: tmdb.name || null,
        released_season_count: count,
        latest_season_number: latest ? latest.season_number : null,
        latest_season_air_date: latest ? latest.air_date : null,
        last_checked_at: new Date().toISOString(),
        ...(changed ? { last_change_at: new Date().toISOString() } : {}),
      });
    } catch (e) {
      console.error(`[new-seasons] registry upsert failed for ${tmdbId}: ${e.message}`);
      errors++;
    }

    // 4. Reconcile each user's copy of the show.
    for (const s of byTmdb.get(tmdbId)) {
      if (s.status === 'watched') continue; // registry only, see step 1
      if (newEp && s.status === 'watching' && !mutedNewEpisode.has(s.user_id)) {
        if (!newEpisodes.has(s.user_id)) newEpisodes.set(s.user_id, []);
        newEpisodes.get(s.user_id).push({ show: s, ep: newEp });
      }
      try {
        const alertsMuted = mutedNewSeason.has(s.user_id);

        // 4a. Dated heads-up for a not-yet-aired season the user hasn't seen.
        //     Independent of the baseline/new_season logic below; the dedup
        //     index keeps it to one per user per season. No card badge.
        const seenCount = s.number_of_seasons == null ? count : s.number_of_seasons;
        if (upcoming && upcoming.season_number > seenCount) {
          if (alertsMuted) {
            muted++;
          } else {
            await sbUpsert(
              'notifications',
              {
                user_id: s.user_id,
                type: 'season_upcoming',
                title: s.title,
                body: `Season ${upcoming.season_number} premieres ${fmtDate(upcoming.air_date)}`,
                show_id: s.id,
                tmdb_id: tmdbId,
                season_count: upcoming.season_number,
                season_number: upcoming.season_number,
                push_pending: true,
              },
              { ignoreDuplicates: true, onConflict: 'user_id,type,tmdb_id,season_count' }
            );
            headsups++;
          }
        }

        // 4b. Baseline / new-season-is-out.
        if (s.number_of_seasons == null) {
          await sbPatch(`shows?id=eq.${s.id}`, { number_of_seasons: count });
          baselined++;
          continue;
        }
        if (count <= s.number_of_seasons) continue;

        // The card badge is passive state, set regardless of the alert pref.
        await sbPatch(`shows?id=eq.${s.id}`, {
          number_of_seasons: count,
          new_season_available: true,
        });
        if (alertsMuted) {
          muted++;
          continue;
        }
        await sbUpsert(
          'notifications',
          {
            user_id: s.user_id,
            type: 'new_season',
            title: s.title,
            body: latest
              ? `Season ${latest.season_number} is out`
              : 'A new season is out',
            show_id: s.id,
            tmdb_id: tmdbId,
            season_count: count,
            season_number: latest ? latest.season_number : null,
            push_pending: true,
          },
          { ignoreDuplicates: true, onConflict: 'user_id,type,tmdb_id,season_count' }
        );
        notified++;
        console.log(`[new-seasons] notified user ${s.user_id} -> ${s.title} (S${latest ? latest.season_number : '?'})`);
      } catch (e) {
        console.error(`[new-seasons] reconcile failed for show ${s.id}: ${e.message}`);
        errors++;
      }
    }

    await sleep(120); // be polite to TMDB
  }

  // 4c. New episodes: one notification per user per run, combining their
  //     shows. Each row lists the episodes it covered in meta.eps
  //     ("tmdb:season:episode"), so the 3-day lookback never repeats one.
  //     Older rows (before meta.eps) used season_count = the air date they
  //     covered, so any episode aired that day counts as already sent.
  const todayKey = Number(new Date().toISOString().slice(0, 10).replace(/-/g, ''));
  const since = new Date(Date.now() - (EP_LOOKBACK_DAYS + 3) * 86400000).toISOString();
  const sentRows = newEpisodes.size
    ? await sbGet(`notifications?select=user_id,season_count,meta&type=eq.new_episode&created_at=gte.${since}`)
    : [];
  const sentEps = new Set();
  const legacyDays = new Set();
  for (const r of sentRows) {
    const eps = r.meta && Array.isArray(r.meta.eps) ? r.meta.eps : null;
    if (eps) eps.forEach((k) => sentEps.add(`${r.user_id}|${k}`));
    else if (r.season_count) legacyDays.add(`${r.user_id}|${r.season_count}`);
  }
  const epKey = (x) => `${x.show.tmdb_id}:${x.ep.season_number}:${x.ep.episode_number}`;
  const alreadyAlerted = (userId, x) =>
    sentEps.has(`${userId}|${epKey(x)}`) ||
    legacyDays.has(`${userId}|${Number(x.ep.air_date.replace(/-/g, ''))}`);
  let episodeAlerts = 0;
  for (const [userId, all] of newEpisodes) {
    const list = all.filter((x) => !alreadyAlerted(userId, x));
    if (!list.length) continue;
    list.sort((a, b) => a.show.title.localeCompare(b.show.title));
    const first = list[0];
    const titles = list.map((x) => x.show.title);
    const body = list.length === 1
      ? `New episode is ready to watch (S${first.ep.season_number} E${first.ep.episode_number})`
      : (titles.length === 2 ? titles.join(' and ') : titles.slice(0, -1).join(', ') + ' and ' + titles[titles.length - 1]) + ' have new episodes';
    try {
      await sbUpsert(
        'notifications',
        {
          user_id: userId,
          type: 'new_episode',
          title: list.length === 1 ? first.show.title : 'New episodes are ready',
          body,
          show_id: first.show.id,
          tmdb_id: first.show.tmdb_id,
          season_count: todayKey,
          season_number: first.ep.season_number,
          meta: { eps: list.map(epKey) },
          push_pending: true,
        },
        { ignoreDuplicates: true, onConflict: 'user_id,type,tmdb_id,season_count' }
      );
      episodeAlerts++;
    } catch (e) {
      console.error(`[new-seasons] new-episode alert failed for user ${userId}: ${e.message}`);
      errors++;
    }
  }

  // 4d. "Shows you shared": once a day, tell each person which friends
  //     added a show through them in the last 24h (shows.source =
  //     living_room / lounge / show_talk, influenced_by = them -- set by the
  //     app only for someone in one of their rooms). Bell only, no push.
  //     Dedup key: tmdb_id 0 + the date, so a re-run never repeats it.
  let sharedAlerts = 0;
  try {
    const since = new Date(Date.now() - 86400000).toISOString();
    const adds = await sbGet(
      'shows?select=user_id,title,influenced_by,added_at' +
        '&source=in.(living_room,lounge,show_talk)&influenced_by=not.is.null' +
        `&added_at=gte.${since}&order=added_at.asc`
    );
    const mutedShared = new Set(
      (await sbGet('notification_prefs?select=user_id&shared_add=is.false')).map((r) => r.user_id)
    );
    const byInfluencer = new Map();
    for (const a of adds) {
      if (a.influenced_by === a.user_id || mutedShared.has(a.influenced_by)) continue;
      if (!byInfluencer.has(a.influenced_by)) byInfluencer.set(a.influenced_by, []);
      byInfluencer.get(a.influenced_by).push(a);
    }
    const adderIds = [...new Set(adds.map((a) => a.user_id))];
    const names = new Map();
    if (adderIds.length) {
      const us = await sbGet(`users?select=id,first_name,last_initial&id=in.(${adderIds.join(',')})`);
      us.forEach((u) => names.set(u.id, u.first_name + (u.last_initial ? ' ' + u.last_initial + '.' : '')));
    }
    const todayKey = Number(new Date().toISOString().slice(0, 10).replace(/-/g, ''));
    for (const [influencer, list] of byInfluencer) {
      const people = [...new Set(list.map((a) => names.get(a.user_id) || 'A friend'))];
      const title = people.length === 1
        ? `${people[0]} added ${list.length === 1 ? 'a show' : list.length + ' shows'} you shared`
        : `${people[0]} and ${people.length - 1} other${people.length > 2 ? 's' : ''} added shows you shared`;
      const parts = list.map((a) => `${names.get(a.user_id) || 'A friend'}: ${a.title}`);
      const body = parts.slice(0, 4).join(' · ') + (parts.length > 4 ? ` · +${parts.length - 4} more` : '');
      try {
        await sbUpsert(
          'notifications',
          { user_id: influencer, type: 'shared_add', title, body, tmdb_id: 0, season_count: todayKey, push_pending: false },
          { ignoreDuplicates: true, onConflict: 'user_id,type,tmdb_id,season_count' }
        );
        sharedAlerts++;
      } catch (e) {
        console.error(`[new-seasons] shared-add alert failed for ${influencer}: ${e.message}`);
      }
    }
  } catch (e) {
    // e.g. sql/add_join_and_share_alerts.sql not run yet (no shared_add column)
    console.error(`[new-seasons] shared-add step skipped: ${e.message}`);
  }

  // 5. Phone alerts: rows above went in with push_pending; /api/push (the
  //    same sender comment alerts use) claims and delivers them to anyone
  //    with alerts on. Duplicate rows were ignored, so nothing re-pushes.
  //    Rows older than 15 minutes are dropped by the sender, hence once at
  //    the end rather than in a separate later job.
  try {
    const res = await fetch(`${PUSH_URL}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    console.log(`[new-seasons] push flush -> ${res.status} ${await res.text()}`);
  } catch (e) {
    console.error(`[new-seasons] push flush failed: ${e.message}`);
  }

  console.log(
    `[new-seasons] done: checked=${checked} baselined=${baselined} notified=${notified} headsups=${headsups} muted=${muted} episodeAlerts=${episodeAlerts} sharedAlerts=${sharedAlerts} skipped=${skipped} errors=${errors}`
  );
  if (errors > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error('[new-seasons] fatal:', e);
  process.exit(1);
});
