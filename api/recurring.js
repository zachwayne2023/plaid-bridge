// Finds recurring payments (bills, subscriptions, loan payments) and paychecks in your
// bank history, so the tracker can fill in due days and amounts. Read-only.
const { plaid, redis, guard, send, ITEMS_KEY } = require('../lib/shared');
const store = require('../lib/store');

module.exports = async (req, res) => {
  if (!guard(req, res, 'GET')) return;
  try {
    const raw = (await redis().hgetall(ITEMS_KEY)) || {};
    const client = plaid();
    const outflows = [], inflows = [], notes = [];
    for (const [, v] of Object.entries(raw)) {
      const it = store.parse(v);
      if (!it || !it.access_token) continue;
      try {
        const r = await client.transactionsRecurringGet({ access_token: it.access_token });
        const map = (s, dir) => ({
          institution: it.institution, dir,
          description: s.description || '', merchant: s.merchant_name || '',
          category: s.personal_finance_category ? s.personal_finance_category.primary : '',
          detail: s.personal_finance_category ? s.personal_finance_category.detailed : '',
          frequency: s.frequency, status: s.status, active: s.is_active,
          first: s.first_date, last: s.last_date, next: s.predicted_next_date || null,
          avg: s.average_amount ? Math.abs(s.average_amount.amount) : null,
          lastAmt: s.last_amount ? Math.abs(s.last_amount.amount) : null,
          count: (s.transaction_ids || []).length,
        });
        (r.data.outflow_streams || []).forEach(s => outflows.push(map(s, 'out')));
        (r.data.inflow_streams || []).forEach(s => inflows.push(map(s, 'in')));
      } catch (e) {
        const d = e && e.response && e.response.data;
        if (d && d.error_code === 'PRODUCT_NOT_READY') notes.push(it.institution + ' is still loading its history. Try again in a few minutes.');
        else if (d && d.error_code === 'ITEM_LOGIN_REQUIRED') notes.push(it.institution + ' needs you to sign in again on the Bank connections page.');
        else notes.push(it.institution + ': ' + (d ? d.error_code : (e && e.message) || 'error'));
      }
    }
    send(res, 200, { outflows, inflows, notes });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
};
