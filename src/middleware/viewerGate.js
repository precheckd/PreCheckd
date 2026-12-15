// Keeps a free viewer account (see services/viewerTier.js) inside what it is for: the candidates who invited them and the
// messages with them. Everything recruiter-only sends them to the "verify and pay" page.
//
// This is a list of recruiter-only areas that are shut, not a list of what is open, because public pages (home, terms,
// jobs, the email checker) must keep working. tests/viewer-tier.test.js reads every route file that uses a recruiter
// session and fails when one is not listed in ROUTE_FILES below, so a new recruiter area cannot slip through unnoticed.
const BLOCKED = [
  /^\/candidate-search(\/|$)/,
  /^\/recruiter-jobs(\/|$)/,
  /^\/mail(\/|$)/,
  /^\/outreach(\/|$)/,
  /^\/signature(\/|$)/,
  /^\/badge(\/|$)/,
  /^\/recruiter(\/|$)/,
  /^\/recruiter-dashboard(\/|$)/,
  /^\/api\/saved-recruiters(\/|$)/,
  /^\/tracker(\/|$)/
];
// Where the recruiter's own "view a candidate" link points; viewers get the limited copy of the same page.
const PROFILE = /^\/recruiter-dashboard\/requests\/([a-f0-9]{24})\/candidate\/?$/;

// Every route file that reads the recruiter session, and what a viewer may do there.
// open: viewers may use it. shut: it is in BLOCKED above. na: nothing a viewer reaches (login plumbing, demo, helpers).
const ROUTE_FILES = {
  'src/routes/account-delete.js': 'open',        // a viewer can delete their own account
  'src/routes/auth.js': 'open',                  // log in / out, reset password
  'src/routes/billing.js': 'open',               // how a viewer upgrades
  'src/routes/candidate-search.js': 'shut',
  'src/routes/candidate.js': 'na',               // only clears the recruiter session on candidate login
  'src/routes/connections.js': 'open',           // the list of people who invited them
  'src/routes/demo.js': 'na',
  'src/routes/founding-invite.js': 'open',       // invite-code redemption on the way to paying
  'src/routes/founding-recruiter.js': 'open',    // phone code and ID check: the upgrade path
  'src/routes/jobs.js': 'open',                  // public job pages; only checks "is this my posting"
  'src/routes/mail.js': 'shut',
  'src/routes/messages.js': 'open',              // messages with the candidates who invited them
  'src/routes/notifications.js': 'open',
  'src/routes/recruiter-dashboard.js': 'shut',   // except the profile page, which is redirected to /viewer/candidate/:id
  'src/routes/recruiter-jobs.js': 'shut',
  'src/routes/recruiter-profile.js': 'shut',
  'src/routes/signature.js': 'shut',
  'src/routes/tracker.js': 'shut',
  'src/routes/verify.js': 'open',                // public verification page
  'src/routes/viewer.js': 'open'
};

function gate(req, res, next) {
  if (!req.viewerLimited) return next();
  const profile = PROFILE.exec(req.path);
  if (profile && req.method === 'GET') {
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    return res.redirect(`/viewer/candidate/${profile[1]}${qs}`);
  }
  if (!BLOCKED.some((re) => re.test(req.path))) return next();
  const wantsJson = req.path.startsWith('/api/') || (req.get('accept') || '').includes('application/json');
  if (wantsJson) return res.status(403).json({ error: 'This needs a verified, paid recruiter account.', upgrade: '/viewer/upgrade' });
  if (req.method !== 'GET') return res.status(403).send('This needs a verified, paid recruiter account.');
  return res.redirect('/viewer/upgrade');
}

module.exports = { gate, BLOCKED, PROFILE, ROUTE_FILES };
