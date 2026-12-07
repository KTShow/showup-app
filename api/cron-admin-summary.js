// ============================================================
// /api/cron-admin-summary — Vercel timer for the Monday numbers email
// ============================================================
// Scheduled in vercel.json (Mondays 11:00 UTC = 6am ET winter, 7am ET
// summer; Vercel may start it any time in that hour). Moved here from a
// GitHub Actions schedule on 2026-12-07 because GitHub started it 5-14
// hours late. Vercel sends "Authorization: Bearer <CRON_SECRET>"; anything
// without it is refused, so outsiders can't trigger the email.
//
// Env (Vercel): CRON_SECRET, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY
// ============================================================

const { sendAdminSummary } = require('./_lib/admin-summary');

module.exports = async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(500).json({ error: 'CRON_SECRET not set' });
  if ((req.headers.authorization || '') !== `Bearer ${secret}`) return res.status(401).json({ error: 'Not allowed' });
  try {
    const out = await sendAdminSummary({
      supabaseUrl: process.env.SUPABASE_URL || 'https://sgnulweruogjfdddwboe.supabase.co',
      serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      resendKey: process.env.RESEND_API_KEY,
      dryRun: req.query && req.query.dry === '1',
    });
    return res.status(200).json(out);
  } catch (e) {
    console.error('admin summary failed:', e);
    return res.status(500).json({ error: String(e.message || e) });
  }
};
