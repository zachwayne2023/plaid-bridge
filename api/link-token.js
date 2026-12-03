// Creates a short-lived token that opens Plaid's "connect your bank" window.
const { plaid, guard, send, plaidError, env } = require('../lib/shared');

module.exports = async (req, res) => {
  if (!guard(req, res, 'POST')) return;
  try {
    const request = {
      user: { client_user_id: 'owner' },
      client_name: 'Debt-Free Tracker',
      products: ['transactions'],
      optional_products: ['liabilities', 'investments'],
      transactions: { days_requested: 365 },
      country_codes: ['US'],
      language: 'en',
    };
    const redirect = env('PLAID_REDIRECT_URI');
    if (redirect) request.redirect_uri = redirect;
    const r = await plaid().linkTokenCreate(request);
    send(res, 200, { link_token: r.data.link_token });
  } catch (e) {
    send(res, 500, plaidError(e));
  }
};
