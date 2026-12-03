// Saves changes made in the tracker. Body: { ops: [{op:'put'|'del', col, id, val}] }
const { guard, send, readJsonBody } = require('../lib/shared');
const store = require('../lib/store');

module.exports = async (req, res) => {
  if (!guard(req, res, 'POST')) return;
  try {
    const body = await readJsonBody(req);
    const ops = Array.isArray(body.ops) ? body.ops.slice(0, 500) : [];
    for (const o of ops) {
      if (o.op !== 'put' && o.op !== 'del') return send(res, 400, { error: 'Bad op' });
      const err = store.valid(o.col, o.id, o.op === 'put' ? o.val : undefined);
      if (err) return send(res, 400, { error: err });
    }
    const n = await store.apply(ops);
    send(res, 200, { ok: true, saved: n });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
};
