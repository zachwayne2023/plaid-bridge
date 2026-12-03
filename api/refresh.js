// Pull the latest from the banks now (the tracker calls this when you open it).
const { guard, send, readJsonBody } = require('../lib/shared');
const { runSync } = require('../lib/sync');

module.exports = async (req, res) => {
  if (!guard(req, res, 'POST')) return;
  try {
    const body = await readJsonBody(req);
    send(res, 200, await runSync({ force: !!body.force }));
  } catch (e) {
    send(res, 500, { error: e.message });
  }
};
