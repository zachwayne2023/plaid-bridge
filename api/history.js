// Looks back through all available bank history for debt payments:
// card/loan-side payments, payments from checking (e.g. ALLY, APPLECARD), and Zelle transfers.
// Read-only: returns candidates for the tracker to review; nothing is saved here.
const { plaid, redis, guard, send, ITEMS_KEY } = require('../lib/shared');
const store = require('../lib/store');
const { debtKeywords } = require('../lib/sync');

const TZ = 'America/New_York';
const ymd = d => d.toLocaleDateString('en-CA', { timeZone: TZ });
const norm = s => String(s || '').toLowerCase();

function zelleRecipient(t) {
  const raw = (t.name || '') + ' ' + (t.original_description || '');
  const m = raw.match(/zelle[^a-z]*(?:payment|pmt|transfer)?\s*(?:to|sent to)?\s+([a-z][a-z .'-]{2,40})/i);
  let who = m ? m[1] : (t.counterparties && t.counterparties[0] && t.counterparties[0].name) || '';
  who = who.replace(/\b(conf(irmation)?|ref|id|on|for)\b.*$/i, '').replace(/\s+/g, ' ').trim();
  return who || 'Unknown';
}

module.exports = async (req, res) => {
  if (!guard(req, res, 'GET')) return;
  try {
    const r = redis();
    const [itemsRaw, linksRaw, debts] = await Promise.all([r.hgetall(ITEMS_KEY), r.hgetall('t:links'), store.getCol('debts')]);
    const links = {};
    for (const [id, v] of Object.entries(linksRaw || {})) { const o = store.parse(v); if (o) links[id] = o; }
    const client = plaid();
    const end = ymd(new Date()), start = ymd(new Date(Date.now() - 730 * 864e5));
    const out = [], zelle = [], notes = [], coverage = {};
    for (const [, v] of Object.entries(itemsRaw || {})) {
      const it = store.parse(v);
      if (!it || !it.access_token) continue;
      let txs = [];
      try {
        let offset = 0, total = 1;
        while (offset < total && offset < 5000) {
          const resp = await client.transactionsGet({ access_token: it.access_token, start_date: start, end_date: end, options: { count: 500, offset, include_original_description: true } });
          total = resp.data.total_transactions;
          txs.push(...resp.data.transactions);
          offset += resp.data.transactions.length;
          if (!resp.data.transactions.length) break;
        }
      } catch (e) {
        const d = e && e.response && e.response.data;
        notes.push(it.institution + ': ' + (d && d.error_code === 'PRODUCT_NOT_READY' ? 'still loading its history, try again in a few minutes' : (d ? d.error_code : e.message)));
        continue;
      }
      const dates = txs.map(t => t.date).sort();
      if (dates.length) coverage[it.institution] = { from: dates[0], to: dates[dates.length - 1] };
      for (const t of txs) {
        if (t.pending) continue;
        const link = links[t.account_id];
        if (!link) continue;
        const raw = norm(t.name + ' ' + (t.merchant_name || '') + ' ' + (t.original_description || ''));
        const cat = t.personal_finance_category ? t.personal_finance_category.primary : '';
        const base = { tx: t.transaction_id, date: t.date, name: (t.merchant_name || t.name || '').slice(0, 60), institution: it.institution };
        if (link.kind === 'debt' && t.amount < 0 && (cat === 'LOAN_PAYMENTS' || cat === 'TRANSFER_IN' || /payment|thank you|autopay|pymt/.test(raw))) {
          out.push({ ...base, amount: Math.round(-t.amount * 100) / 100, debt: link.id, side: 'card' });
          continue;
        }
        if (link.kind !== 'cash' || t.amount <= 0) continue;
        if (/zelle/.test(raw)) { zelle.push({ ...base, amount: t.amount, who: zelleRecipient(t) }); continue; }
        if (cat === 'LOAN_PAYMENTS' || /payment|pymt|paymt|autopay|epay|e-pay/.test(raw)) {
          let best = null, score = 0;
          for (const [id, d] of Object.entries(debts)) {
            let s = 0;
            for (const w of debtKeywords(d)) if (raw.includes(w)) s += w.length;
            if (!s) continue;
            if (typeof d.pay === 'number' && Math.abs(d.pay - t.amount) <= 2) s += 3; // amount looks like this debt's usual payment
            if (s > score) { score = s; best = id; }
          }
          if (best) out.push({ ...base, amount: t.amount, debt: best, side: 'checking' });
        }
      }
    }
    send(res, 200, { payments: out, zelle, coverage, notes });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
};
