// ============================================================
// api/_lib/admin-summary.js — the Monday numbers email for ShowUp admins
// ============================================================
// Shared by /api/cron-admin-summary (Vercel timer, Mondays 11:00 UTC =
// 6am ET winter / 7am ET summer) and scripts/send-admin-summary.mjs (run
// by hand from GitHub Actions). Headline numbers only -- no names or
// emails in anyone's inbox. Data: _admin_members() + admin_tile_counts().
// ============================================================

const SITE = 'https://showuproom.com';
const FROM = 'ShowUp <recap@showuproom.com>';

const days = (d) => (d ? (Date.now() - new Date(d).getTime()) / 864e5 : Infinity);
const pct = (n, of) => (of ? Math.round((n * 100) / of) : 0);

function summarize(all) {
  const newer = all.filter((m) => days(m.joined) < 7);
  const prior = all.filter((m) => days(m.joined) >= 7);
  const n = {
    total: all.length,
    newThisWeek: newer.length,
    newWith3: newer.filter((m) => m.shows >= 3).length,
    active: all.filter((m) => days(m.last_visit) < 7).length,
    activePrior: prior.filter((m) => days(m.last_visit) < 7).length,
    alerts: all.filter((m) => m.alerts_on).length,
    installed: all.filter((m) => m.uses_app || m.home_screen).length,
    app: all.filter((m) => m.uses_app).length,
    quiet: all.filter((m) => days(m.last_visit) >= 14).length,
  };
  return n;
}

// Room tile counts (sql/add_tile_opens.sql), last 7 days, admins left out.
// Returns [] if the table isn't there yet, so the email still goes out.
const TILES = [
  ['room', 'Entered a room'],
  ['crew', 'Your Crowd (taps back to it; it opens first on its own)'],
  ['picks', "Friends' Favorites"],
  ['showtalk', 'Show Talk'],
  ['conversations', 'Around the Room'],
  ['lounge', 'The Lounge'],
];
async function tileRows() {
  try {
    const got = (await sb('rpc/admin_tile_counts', { method: 'POST', body: JSON.stringify({ p_days: 7 }) })) || [];
    const by = Object.fromEntries(got.map((r) => [r.tile, r]));
    return TILES.map(([k, label]) => {
      const r = by[k];
      return [label, r ? `${r.people} ${Number(r.people) === 1 ? 'person' : 'people'}, ${r.opens} opens` : '0'];
    });
  } catch (e) {
    console.warn('tile counts skipped:', e.message);
    return [];
  }
}

function render(n, tiles = []) {
  const rows = [
    ['Members', `${n.total}`],
    ['New this week', `${n.newThisWeek}` + (n.newThisWeek ? ` (${n.newWith3} added 3+ shows)` : '')],
    ['Active this week', `${n.active} (${pct(n.active, n.total)}%)`],
    ['Alerts on', `${n.alerts} (${pct(n.alerts, n.total)}%)`],
    ['iPhone app or Home Screen', `${n.installed} (${pct(n.installed, n.total)}%), ${n.app} on the iPhone app`],
    ['Not in for 2+ weeks', `${n.quiet}`],
  ];
  const html = `<!doctype html><html><body style="margin:0;background:#FBF7F2;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FBF7F2;"><tr><td align="center" style="padding:24px 16px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fff;border-radius:12px;padding:24px;">
      <tr><td colspan="2" style="font-size:22px;font-weight:800;color:#C4622D;padding-bottom:4px;">ShowUp</td></tr>
      <tr><td colspan="2" style="font-size:16px;color:#3A3A3A;padding-bottom:14px;">Your Monday numbers</td></tr>
      ${rows.map(([k, v]) => `<tr><td style="padding:9px 0;border-top:1px solid #eee;font-size:15px;color:#555;">${k}</td><td align="right" style="padding:9px 0;border-top:1px solid #eee;font-size:15px;font-weight:700;color:#3A3A3A;">${v}</td></tr>`).join('')}
      ${tiles.length ? `<tr><td colspan="2" style="padding:20px 0 6px;font-size:16px;font-weight:700;color:#6B2D4E;">Room tiles opened this week</td></tr>
      <tr><td colspan="2" style="padding-bottom:6px;font-size:13px;color:#777;">Members only, admins not counted.</td></tr>
      ${tiles.map(([k, v]) => `<tr><td style="padding:8px 0;border-top:1px solid #eee;font-size:14px;color:#555;">${k}</td><td align="right" style="padding:8px 0;border-top:1px solid #eee;font-size:14px;font-weight:700;color:#3A3A3A;white-space:nowrap;">${v}</td></tr>`).join('')}` : ''}
      <tr><td colspan="2" style="padding-top:18px;font-size:14px;color:#555;line-height:1.5;">
        Names and details: <a href="${SITE}/" style="color:#C4622D;font-weight:700;text-decoration:none;">ShowUp</a> &rarr; Settings &rarr; Admin &rarr; Members.
        "iPhone app or Home Screen" fills in as people visit, since the app started recording it on Oct 27.
      </td></tr>
    </table>
  </td></tr></table></body></html>`;
  const text = ['ShowUp: your Monday numbers', '', ...rows.map(([k, v]) => `${k}: ${v}`), '',
    ...(tiles.length ? ['Room tiles opened this week (admins not counted):', ...tiles.map(([k, v]) => `${k}: ${v}`), ''] : []),
    `Names and details: ${SITE} > Settings > Admin > Members`].join('\n');
  return { subject: `ShowUp this week: ${n.active} active, ${n.newThisWeek} new`, html, text };
}

async function adminEmails() {
  const admins = await sb('users?select=email&is_admin=is.true');
  return admins.map((a) => a.email).filter(Boolean);
}


// opts: { supabaseUrl, serviceKey, resendKey, dryRun, log }
async function sendAdminSummary(opts) {
  const log = opts.log || console.log;
  const headers = { apikey: opts.serviceKey, Authorization: `Bearer ${opts.serviceKey}`, 'Content-Type': 'application/json' };
  sbImpl = async (path, init) => {
    const res = await fetch(`${opts.supabaseUrl}/rest/v1/${path}`, Object.assign({ headers }, init));
    if (!res.ok) throw new Error(`${path} -> ${res.status} ${await res.text()}`);
    return res.json();
  };
  const all = (await sb('rpc/_admin_members', { method: 'POST', body: '{}' })) || [];
  const msg = render(summarize(all), await tileRows());
  const to = await adminEmails();
  log(`${all.length} members; sending to ${to.length} admin(s)${opts.dryRun ? ' (dry run)' : ''}`);
  if (opts.dryRun) { log(msg.subject + '\n\n' + msg.text); return { sent: false, members: all.length }; }
  if (!to.length) throw new Error('No admin emails found');
  if (!opts.resendKey) throw new Error('No RESEND_API_KEY');
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${opts.resendKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM, to, subject: msg.subject, html: msg.html, text: msg.text }),
  });
  if (!res.ok) throw new Error(`resend ${res.status} ${await res.text()}`);
  log('sent');
  return { sent: true, members: all.length, admins: to.length };
}

let sbImpl = null;
function sb(path, init) { return sbImpl(path, init); }

module.exports = { sendAdminSummary };
