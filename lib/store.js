// Tracker data, stored in Upstash Redis. Each collection is a hash: id -> JSON.
const { redis } = require('./shared');

const COLS = ['settings', 'bills', 'debts', 'pays', 'spend', 'goals', 'assets'];
const ID_RE = /^[\w-]{1,80}$/;
const key = col => 't:' + col;

function parse(v) { if (v && typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } }

async function getCol(col) {
  const raw = (await redis().hgetall(key(col))) || {};
  const out = {};
  for (const [id, v] of Object.entries(raw)) { const o = parse(v); if (o && typeof o === 'object') out[id] = o; }
  return out;
}

async function getAll() {
  const r = redis();
  const p = r.pipeline();
  COLS.forEach(c => p.hgetall(key(c)));
  p.hgetall('t:accounts');
  p.hgetall('t:links');
  const res = await p.exec();
  const data = {};
  COLS.forEach((c, i) => {
    const raw = res[i] || {};
    data[c] = {};
    for (const [id, v] of Object.entries(raw)) { const o = parse(v); if (o && typeof o === 'object') data[c][id] = o; }
  });
  const accounts = {}, links = {};
  for (const [id, v] of Object.entries(res[COLS.length] || {})) { const o = parse(v); if (o) accounts[id] = o; }
  for (const [id, v] of Object.entries(res[COLS.length + 1] || {})) { const o = parse(v); if (o) links[id] = o; }
  return { data, accounts, links };
}

function valid(col, id, val) {
  if (!COLS.includes(col)) return 'Unknown collection';
  if (!ID_RE.test(String(id))) return 'Bad id';
  if (val !== undefined) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) return 'Bad value';
    if (JSON.stringify(val).length > 20000) return 'Value too large';
  }
  return null;
}

// ops: [{op:'put'|'del', col, id, val}]
async function apply(ops) {
  const p = redis().pipeline();
  let n = 0;
  for (const o of ops) {
    if (o.op === 'put') { p.hset(key(o.col), { [o.id]: JSON.stringify(o.val) }); n++; }
    else if (o.op === 'del') { p.hdel(key(o.col), o.id); n++; }
  }
  if (n) await p.exec();
  return n;
}

module.exports = { COLS, ID_RE, getCol, getAll, valid, apply, parse };
