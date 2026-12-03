// After you finish connecting a bank, saves that connection (kept private in Upstash).
const { plaid, redis, guard, send, plaidError, ITEMS_KEY, readJsonBody } = require('../lib/shared');

module.exports = async (req, res) => {
  if (!guard(req, res, 'POST')) return;
  try {
    const body = await readJsonBody(req);
    const publicToken = String(body.public_token || '');
    if (!publicToken) return send(res, 400, { error: 'Missing public_token' });
    const r = await plaid().itemPublicTokenExchange({ public_token: publicToken });
    const inst = body.institution && typeof body.institution === 'object' ? body.institution : {};
    const record = {
      access_token: r.data.access_token,
      institution: String(inst.name || 'Bank').slice(0, 80),
      institution_id: String(inst.institution_id || '').slice(0, 40),
      added: new Date().toISOString(),
    };
    await redis().hset(ITEMS_KEY, { [r.data.item_id]: JSON.stringify(record) });
    send(res, 200, { ok: true, institution: record.institution });
  } catch (e) {
    send(res, 500, plaidError(e));
  }
};
