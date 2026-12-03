// Called once a day by Vercel Cron so balances stay fresh even if you don't open the tracker.
// It returns no data, only whether it ran, and it won't run more than every 20 minutes.
const { send } = require('../lib/shared');
const { runSync } = require('../lib/sync');

module.exports = async (req, res) => {
  try {
    const s = await runSync({ force: false });
    send(res, 200, { ok: true, skipped: s.skipped || null });
  } catch (e) {
    send(res, 500, { ok: false });
  }
};
