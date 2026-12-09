// Extra domains we own (precheckd.academy, used for cold email) send anyone who visits straight to the main site.
// Permanent redirect, path and query kept. Override with REDIRECT_HOSTS (comma separated) and CANONICAL_ORIGIN.
const DEFAULT_HOSTS = ['precheckd.academy', 'www.precheckd.academy'];

function redirectHosts(opts = {}) {
  const hosts = (opts.hosts || (process.env.REDIRECT_HOSTS ? process.env.REDIRECT_HOSTS.split(',') : DEFAULT_HOSTS))
    .map((h) => h.trim().toLowerCase()).filter(Boolean);
  const origin = (opts.origin || process.env.CANONICAL_ORIGIN || 'https://precheckd.com').replace(/\/+$/, '');
  return function (req, res, next) {
    const host = String(req.hostname || '').toLowerCase();
    if (hosts.includes(host)) return res.redirect(301, origin + req.originalUrl);
    next();
  };
}

module.exports = { redirectHosts, DEFAULT_HOSTS };
