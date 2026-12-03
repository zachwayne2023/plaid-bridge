// Everything the tracker page needs in one call.
const { guard, send } = require('../lib/shared');
const store = require('../lib/store');

module.exports = async (req, res) => {
  if (!guard(req, res, 'GET')) return;
  try {
    send(res, 200, await store.getAll());
  } catch (e) {
    send(res, 500, { error: e.message });
  }
};
