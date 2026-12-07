// ============================================================
// send-admin-summary.mjs — run the Monday numbers email BY HAND
// ============================================================
// The Monday send itself is a Vercel timer (/api/cron-admin-summary, see
// vercel.json). This script is for manual runs from GitHub Actions
// (.github/workflows/send-admin-summary.yml > Run workflow). The email is
// built in api/_lib/admin-summary.js so both paths send the same thing.
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY
// Optional: DRY_RUN=1 -- print the email, send nothing
// ============================================================

import lib from '../api/_lib/admin-summary.js';

function need(name) {
  const v = process.env[name];
  if (!v) { console.error(`Missing required env var: ${name}`); process.exit(1); }
  return v;
}

const dryRun = !!process.env.DRY_RUN;
lib.sendAdminSummary({
  supabaseUrl: need('SUPABASE_URL'),
  serviceKey: need('SUPABASE_SERVICE_ROLE_KEY'),
  resendKey: dryRun ? process.env.RESEND_API_KEY : need('RESEND_API_KEY'),
  dryRun,
}).catch((e) => { console.error(e); process.exit(1); });
