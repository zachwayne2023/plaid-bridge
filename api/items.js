// Lists which banks are connected (names only, never the private tokens).
const { plaid, redis, guard, send, ITEMS_KEY } = require('../lib/shared');

function parse(v) { if (v && typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } }

module.exports = async (req, res) => {
  if (!guard(req, res, 'GET')) return;
  try {
    const all = (await redis().hgetall(ITEMS_KEY)) || {};
    const client = plaid();
    const out = [];
    for (const [itemId, raw] of Object.entries(all)) {
      const it = parse(raw);
      if (!it) continue;
      let accounts = [];
      let status = 'ok';
      try {
        const r = await client.accountsGet({ access_token: it.access_token });
        accounts = r.data.accounts.map(a => ({ name: a.name, mask: a.mask, type: a.type, subtype: a.subtype }));
      } catch (e) {
        const d = e && e.response && e.response.data;
        status = d && d.error_code === 'ITEM_LOGIN_REQUIRED' ? 'needs sign-in again' : 'error';
      }
      out.push({ item_id: itemId, institution: it.institution, added: it.added, status, accounts });
    }
    send(res, 200, { items: out, slots_note: 'Plaid Trial allows 10 bank connections in total. Removing one does not free its slot.' });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
};
