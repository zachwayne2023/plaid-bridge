// Choose what a bank account counts as: one of your debts, cash, or ignore.
// Body: { account_id, kind: 'debt'|'cash'|'ignore', id? }
const { guard, send, readJsonBody, redis } = require('../lib/shared');
const store = require('../lib/store');

module.exports = async (req, res) => {
  if (!guard(req, res, 'POST')) return;
  try {
    const b = await readJsonBody(req);
    const acct = String(b.account_id || '');
    if (!/^[\w-]{1,100}$/.test(acct)) return send(res, 400, { error: 'Bad account' });
    let link;
    if (b.kind === 'debt') {
      if (!store.ID_RE.test(String(b.id || ''))) return send(res, 400, { error: 'Bad debt' });
      link = { kind: 'debt', id: String(b.id) };
    } else if (b.kind === 'cash') link = { kind: 'cash', as: b.as === 'savings' ? 'savings' : 'checking' };
    else if (b.kind === 'invest' || b.kind === 'ignore') link = { kind: b.kind };
    else return send(res, 400, { error: 'Bad kind' });
    await redis().hset('t:links', { [acct]: JSON.stringify(link) });
    send(res, 200, { ok: true });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
};
