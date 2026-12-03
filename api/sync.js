// Read-only snapshot for the tracker's daily update: balances, card/loan details,
// and recent transactions. Nothing here can move money.
// GET /api/sync?days=10   (header x-bridge-key required)
const { plaid, redis, guard, send, ITEMS_KEY } = require('../lib/shared');

function parse(v) { if (v && typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } }
const ymd = d => d.toISOString().slice(0, 10);

module.exports = async (req, res) => {
  if (!guard(req, res, 'GET')) return;
  const days = Math.max(1, Math.min(90, parseInt((req.query && req.query.days) || '10', 10) || 10));
  try {
    const all = (await redis().hgetall(ITEMS_KEY)) || {};
    const client = plaid();
    const end = new Date();
    const start = new Date(end.getTime() - days * 864e5);
    const result = { generated: end.toISOString(), days, institutions: [] };

    for (const [itemId, raw] of Object.entries(all)) {
      const it = parse(raw);
      if (!it) continue;
      const inst = { item_id: itemId, institution: it.institution, accounts: [], liabilities: null, transactions: [], errors: [] };
      const token = it.access_token;

      try {
        const r = await client.accountsGet({ access_token: token });
        inst.accounts = r.data.accounts.map(a => ({
          account_id: a.account_id, name: a.name, official_name: a.official_name, mask: a.mask,
          type: a.type, subtype: a.subtype,
          balance_current: a.balances.current, balance_available: a.balances.available, limit: a.balances.limit,
        }));
      } catch (e) { inst.errors.push(errText('accounts', e)); }

      try {
        const r = await client.liabilitiesGet({ access_token: token });
        const L = r.data.liabilities || {};
        inst.liabilities = {
          credit: (L.credit || []).map(c => ({
            account_id: c.account_id,
            aprs: (c.aprs || []).map(a => ({ type: a.apr_type, percentage: a.apr_percentage, balance_subject: a.balance_subject_to_apr })),
            minimum_payment: c.minimum_payment_amount, next_due: c.next_payment_due_date,
            last_payment_amount: c.last_payment_amount, last_payment_date: c.last_payment_date,
            last_statement_balance: c.last_statement_balance, overdue: c.is_overdue,
          })),
          student: (L.student || []).map(s => ({
            account_id: s.account_id, interest_rate: s.interest_rate_percentage, minimum_payment: s.minimum_payment_amount,
            next_due: s.next_payment_due_date, last_payment_amount: s.last_payment_amount, last_payment_date: s.last_payment_date,
          })),
        };
      } catch (e) {
        const d = e && e.response && e.response.data;
        if (!(d && (d.error_code === 'PRODUCTS_NOT_SUPPORTED' || d.error_code === 'NO_LIABILITY_ACCOUNTS'))) inst.errors.push(errText('liabilities', e));
      }

      try {
        let offset = 0, total = 1;
        while (offset < total && offset < 1000) {
          const r = await client.transactionsGet({ access_token: token, start_date: ymd(start), end_date: ymd(end), options: { count: 250, offset } });
          total = r.data.total_transactions;
          for (const t of r.data.transactions) {
            inst.transactions.push({
              transaction_id: t.transaction_id, account_id: t.account_id, date: t.date, name: t.name,
              merchant: t.merchant_name, amount: t.amount, pending: t.pending,
              category: t.personal_finance_category ? t.personal_finance_category.primary : null,
              detail: t.personal_finance_category ? t.personal_finance_category.detailed : null,
            });
          }
          offset += r.data.transactions.length;
          if (!r.data.transactions.length) break;
        }
      } catch (e) {
        const d = e && e.response && e.response.data;
        if (!(d && d.error_code === 'PRODUCT_NOT_READY')) inst.errors.push(errText('transactions', e));
        else inst.errors.push('transactions: still loading at the bank, try again later');
      }

      result.institutions.push(inst);
    }
    send(res, 200, result);
  } catch (e) {
    send(res, 500, { error: e.message });
  }
};

function errText(what, e) {
  const d = e && e.response && e.response.data;
  return what + ': ' + (d ? (d.error_code + ' ' + (d.error_message || '')) : (e && e.message) || 'error');
}
