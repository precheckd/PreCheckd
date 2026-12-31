const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const Candidate = require('../models/Candidate');
const Recruiter = require('../models/Recruiter');
const FraudReport = require('../models/FraudReport');
const Message = require('../models/Message');
const SkillRequest = require('../models/SkillRequest');
const SkillResult = require('../models/SkillResult');
const SkillAssessment = require('../models/SkillAssessment');
const skillsService = require('../services/skills');
const staffNotes = require('../services/staffNotes');
const { PUBLIC_EMAIL_DOMAINS, EMAIL_REPORT_THRESHOLD, DOMAIN_REPORT_THRESHOLD } = require('../config/fraudConfig');
const { sendAdminLoginAlertEmail, sendAdminLoginCodeEmail } = require('../services/emailService');
const { getDailyPageViews } = require('../services/googleAnalyticsService');

const SIGNUP_CHART_DAYS = 30;

function countsByDate(aggregateResult, dateRange) {
  const lookup = {};
  aggregateResult.forEach((row) => { lookup[row._id] = row.count; });
  return dateRange.map((date) => lookup[date] || 0);
}

const INTERNAL_ADMIN_SECRET = process.env.INTERNAL_ADMIN_SECRET;

function generateSixDigitCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

// --- CSRF protection (synchronizer token pattern) ---
// Every internal form (suspend/unsuspend, fraud-status changes, dispute
// replies, verification toggles, even the login forms themselves) is a
// plain POST with no other protection against cross-site forgery — a
// logged-in admin who merely loads a malicious page could otherwise have
// one of these POSTs fired on their behalf. A per-session random token is
// generated on first visit, rendered into every form as a hidden field,
// and checked against the session on every state-changing request. Kept
// in the session (already present via express-session) rather than a
// second double-submit cookie, so there's no new dependency and no cookie
// plumbing to get right.
function ensureCsrfToken(req, res, next) {
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  }
  res.locals.csrfToken = req.session.csrfToken;
  next();
}

function tokensMatch(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyCsrfToken(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return next();
  }
  const submitted = (req.body && req.body._csrf) || req.get('x-csrf-token');
  if (!tokensMatch(req.session.csrfToken, submitted)) {
    return res.status(403).send('Your session expired or this form was submitted from somewhere unexpected. Please go back, reload the page, and try again.');
  }
  next();
}

router.use(ensureCsrfToken, verifyCsrfToken);

// --- Brute-force protection on the shared admin secret ---
// This is a single shared password, not per-staff accounts, so there's no
// "lock this one account" option — an IP-based cap is the whole defense,
// same in-memory pattern already used for the public fraud-report endpoint.
// A single Render instance makes this fine; worst case on a restart is the
// limit resets early, not that it silently stops limiting anything.
const LOGIN_RATE_LIMIT_MAX = 10;
const LOGIN_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const loginAttemptLog = new Map(); // ip -> array of failed-attempt timestamps (ms)

// At most one "someone's hammering the admin login" alert per IP per
// window, even though the IP stays rate-limited well past that point —
// one email makes the point; a string of them doesn't add information.
const ALERT_DEBOUNCE_MS = 60 * 60 * 1000;
const lastAlertedAt = new Map(); // ip -> timestamp (ms)

function isOverLoginRateLimit(ip) {
  const now = Date.now();
  const windowStart = now - LOGIN_RATE_LIMIT_WINDOW_MS;
  const timestamps = (loginAttemptLog.get(ip) || []).filter((t) => t > windowStart);
  return timestamps.length >= LOGIN_RATE_LIMIT_MAX;
}

function recordFailedLoginAttempt(ip) {
  const now = Date.now();
  const windowStart = now - LOGIN_RATE_LIMIT_WINDOW_MS;
  const timestamps = (loginAttemptLog.get(ip) || []).filter((t) => t > windowStart);
  timestamps.push(now);
  loginAttemptLog.set(ip, timestamps);

  if (timestamps.length >= LOGIN_RATE_LIMIT_MAX) {
    const alertedAt = lastAlertedAt.get(ip);
    if (!alertedAt || now - alertedAt > ALERT_DEBOUNCE_MS) {
      lastAlertedAt.set(ip, now);
      sendAdminLoginAlertEmail(ip, timestamps.length).catch((error) => {
        console.error('Failed to send admin login alert email:', error);
      });
    }
  }
}

// Real staff session, once fully logged in (secret + emailed code), is capped
// much shorter than the normal 30-day cookie everyone else gets — this is
// the one login on the site that's worth re-proving more often.
const ADMIN_SESSION_MS = 4 * 60 * 60 * 1000; // 4 hours

function requireInternalAuth(req, res, next) {
  if (req.session.isInternalAdmin && req.session.adminSessionExpires > Date.now()) {
    return next();
  }
  req.session.isInternalAdmin = false;
  req.session.adminSessionExpires = null;
  res.redirect('/login');
}

// Step 1 — shared secret
router.get('/login', (req, res) => {
  res.render('internal-login', { error: null, step: 'secret' });
});

router.post('/login', (req, res) => {
  if (isOverLoginRateLimit(req.ip)) {
    return res.render('internal-login', { error: 'Too many attempts from this network. Please try again later.', step: 'secret' });
  }

  const { secret } = req.body;

  if (!INTERNAL_ADMIN_SECRET) {
    return res.render('internal-login', { error: 'INTERNAL_ADMIN_SECRET is not configured on the server.', step: 'secret' });
  }

  if (secret !== INTERNAL_ADMIN_SECRET) {
    recordFailedLoginAttempt(req.ip);
    return res.render('internal-login', { error: 'Incorrect password.', step: 'secret' });
  }

  const code = generateSixDigitCode();
  req.session.adminLoginCode = code;
  req.session.adminLoginCodeExpires = Date.now() + 10 * 60 * 1000; // 10 minutes

  sendAdminLoginCodeEmail(code).catch((error) => {
    console.error('Failed to send admin login code email:', error);
  });

  res.render('internal-login', { error: null, step: 'code' });
});

// Step 2 — emailed code
router.post('/login/verify-code', (req, res) => {
  if (isOverLoginRateLimit(req.ip)) {
    return res.render('internal-login', { error: 'Too many attempts from this network. Please try again later.', step: 'secret' });
  }

  const { code } = req.body;

  if (!req.session.adminLoginCode) {
    return res.render('internal-login', { error: 'Please log in again.', step: 'secret' });
  }
  if (Date.now() > req.session.adminLoginCodeExpires) {
    req.session.adminLoginCode = null;
    return res.render('internal-login', { error: 'That code expired. Please log in again.', step: 'secret' });
  }
  if (!code || code.trim() !== req.session.adminLoginCode) {
    recordFailedLoginAttempt(req.ip);
    return res.render('internal-login', { error: 'Incorrect code.', step: 'code' });
  }

  req.session.adminLoginCode = null;
  req.session.adminLoginCodeExpires = null;
  req.session.isInternalAdmin = true;
  req.session.adminSessionExpires = Date.now() + ADMIN_SESSION_MS;

  res.redirect('/');
});

router.get('/logout', (req, res) => {
  req.session.isInternalAdmin = false;
  req.session.adminSessionExpires = null;
  res.redirect('/login');
});

router.use(requireInternalAuth);

// Landing dashboard — links out to each internal tool
router.get('/', async (req, res) => {
  try {
    const dateRange = require('../services/newMembers').lastDays(SIGNUP_CHART_DAYS);

    const [
      candidateCount,
      flaggedCount,
      disputeThreads,
      signups,
      pageViewsByDay,
    ] = await Promise.all([
      // Only people who finished signing up (see services/verificationReady.js); the rest are in the New members panel.
      Candidate.countDocuments({
        ...require('../services/verificationReady').readyFilter(),
        $or: [
          { 'workHistory.0': { $exists: true } },
          { 'educationHistory.0': { $exists: true } },
          { 'certifications.0': { $exists: true } }
        ]
      }),
      FraudReport.aggregate([
        {
          $group: {
            _id: '$reportedEmail',
            reporters: { $addToSet: '$reporterEmail' }
          }
        },
        { $project: { distinctReporters: { $size: '$reporters' } } },
        { $match: { distinctReporters: { $gte: EMAIL_REPORT_THRESHOLD } } },
        { $count: 'total' }
      ]),
      Message.aggregate([
        { $match: { fraudReportId: { $ne: null } } },
        { $sort: { sentAt: -1 } },
        { $group: { _id: '$fraudReportId', latestSenderType: { $first: '$senderType' } } },
        { $match: { latestSenderType: 'recruiter' } },
        { $count: 'total' }
      ]),
      // Same rules as the New members panel and the People page: no staff tests, no fraud-report stubs, Eastern days.
      require('../services/newMembers').signupSeries({ days: SIGNUP_CHART_DAYS }),
      // Returns null (not an empty series) until GA4 is actually wired up —
      // the dashboard/view treats null as "not connected yet" vs. a real
      // all-zero traffic day, so it never looks like the site has no visitors.
      getDailyPageViews(SIGNUP_CHART_DAYS).catch((error) => {
        console.error('Failed to load Google Analytics page views:', error);
        return null;
      }),
    ]);

    const vcDigest = await require('../services/verificationCases').digestSummary();
    const verificationCount = vcDigest.calls + vcDigest.replies + vcDigest.contacts;
    const catalogRequestCount = (await require('../models/CatalogRequest').aggregate([{ $match: { status: 'requested' } }, { $group: { _id: { k: '$kind', n: '$key' } } }])).length;
    const skillRequestCount = (await SkillRequest.distinct('key', { status: { $in: ['requested', 'building'] } })).length;

    const creditRequestCount = await require('../models/CreditRequest').countDocuments({ status: 'open' });
    const inviteRequestCount = await require('../models/FoundingInvite').countDocuments({ status: 'requested' });
    const linkedInShareCount = await require('../services/linkedInShares').waitingCount();
    const customTestCount = (await require('../services/roleTests').customQueue()).length;
    const referenceCount = await require('../services/references').pendingCount();
    const redditCount = await require('../services/redditAlerts').waitingCount();

    // Every new account with how far it got, so a signup (or one that stalled) is visible the day it happens.
    const newMembers = await require('../services/newMembers').listNewMembers().catch((error) => {
      console.error('Failed to load new members:', error);
      return { rows: [], summary: { total: 0, new24h: 0, members: 0, stalled: 0 }, failed: true };
    });
    const outsideUsCount = await require('../models/OutsideInterest').countDocuments({});
    const chatGapCount = await require('../models/ChatLog').countDocuments({ noAnswer: true, createdAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } });
    const integrityCount = await SkillResult.countDocuments({ status: 'completed', held: true, reviewDecision: null });
    const hireReviewCount = (await require('../services/hireReview').listHireReviews()).length;
    const extensionReviewCount = await require('../services/postingExtension').pendingCount();

    res.render('internal-dashboard', {
      newMembers,
      newMembersHelpers: { fmtWhen: require('../services/newMembers').fmtWhen, ago: require('../services/newMembers').ago },
      integrityCount,
      chatGapCount,
      outsideUsCount,
      hireReviewCount,
      extensionReviewCount,
      skillRequestCount,
      customTestCount, referenceCount, redditCount, creditRequestCount, inviteRequestCount, linkedInShareCount,
      catalogRequestCount,
      verificationCount,
      verificationOpen: vcDigest.open,
      verificationCalls: vcDigest.calls,
      verificationReplies: vcDigest.replies,
      verificationContacts: vcDigest.contacts,
      candidateCount,
      flaggedCount: flaggedCount[0]?.total || 0,
      disputeAttentionCount: disputeThreads[0]?.total || 0,
      signupChart: { labels: signups.labels, recruiters: signups.recruiters, candidates: signups.candidates },
      trafficChart: pageViewsByDay ? { labels: dateRange, views: countsByDate(pageViewsByDay, dateRange) } : null,
    });
  } catch (error) {
    console.error('Error loading internal dashboard:', error);
    res.status(500).send('Server error');
  }
});

// Held skill-test attempts (CoderByte flagged cheating or AI use), oldest first.
router.get('/integrity-review', async (req, res) => {
  try {
    const held = await SkillResult.find({ status: 'completed', held: true, reviewDecision: null }).sort({ completedAt: 1 });
    const [cands, asms] = await Promise.all([
      Candidate.find({ _id: { $in: held.map((r) => r.candidateId) } }),
      SkillAssessment.find({ assessmentId: { $in: held.map((r) => r.assessmentId) } })
    ]);
    const cById = new Map(cands.map((c) => [String(c._id), c]));
    const aById = new Map(asms.map((a) => [a.assessmentId, a]));
    res.render('internal-integrity-list', {
      rows: held.map((r) => ({ r, candidate: cById.get(String(r.candidateId)), assessment: aById.get(r.assessmentId) }))
    });
  } catch (error) {
    console.error('Error loading integrity review:', error);
    res.status(500).send('Server error');
  }
});

router.get('/integrity-review/:id', async (req, res) => {
  try {
    const result = await SkillResult.findById(req.params.id);
    if (!result) return res.status(404).send('Attempt not found.');
    const [candidate, assessment, history] = await Promise.all([
      Candidate.findById(result.candidateId),
      SkillAssessment.findOne({ assessmentId: result.assessmentId }),
      SkillResult.find({ candidateId: result.candidateId, status: 'completed' }).sort({ completedAt: -1 })
    ]);
    const asms = await SkillAssessment.find({ assessmentId: { $in: history.map((h) => h.assessmentId) } });
    const nameOf = new Map(asms.map((a) => [a.assessmentId, a.name]));
    res.render('internal-integrity-detail', {
      result, candidate, assessment,
      summary: assessment && assessment.kind === 'title' ? skillsService.titleSummary(result, assessment) : null,
      history: history.map((h) => ({ h, name: nameOf.get(h.assessmentId) || h.assessmentId })),
      rejections: history.filter((h) => h.reviewDecision === 'rejected' && !h.rejectionCleared).length,
      maxRejections: skillsService.MAX_REJECTIONS
    });
  } catch (error) {
    console.error('Error loading integrity detail:', error);
    res.status(500).send('Server error');
  }
});

router.post('/integrity-review/:id/decision', async (req, res) => {
  try {
    const result = await SkillResult.findById(req.params.id);
    if (!result) return res.status(404).send('Attempt not found.');
    const decision = req.body.decision === 'approve' ? 'approved' : req.body.decision === 'reject' ? 'rejected' : null;
    if (!decision) return res.status(400).send('Invalid decision.');
    await skillsService.decideReview(result, decision, req.body.note);
    res.redirect('/integrity-review');
  } catch (error) {
    console.error('Error saving integrity decision:', error);
    res.status(500).send('Server error');
  }
});

router.post('/integrity-review/:id/clear', async (req, res) => {
  try {
    const result = await SkillResult.findById(req.params.id);
    if (!result) return res.status(404).send('Attempt not found.');
    await skillsService.clearRejections(result.candidateId, result.assessmentId);
    res.redirect(`/integrity-review/${result._id}`);
  } catch (error) {
    console.error('Error clearing rejections:', error);
    res.status(500).send('Server error');
  }
});

// Postings waiting for a custom test. Staff copy the job description into CoderByte's "generate a test from a job
// description", edit the title, save, then paste the test id (or link) here; applicants are released at once.
router.get('/custom-tests', async (req, res) => {
  try {
    const { businessHoursSince, slaFlag } = require('../utils/businessTime');
    const rows = (await require('../services/roleTests').customQueue()).map((r) => {
      const hours = businessHoursSince(r.posting.customTestRequestedAt);
      return { id: String(r.posting._id), title: r.posting.title, company: r.posting.hiringCompany, level: r.posting.seniorityLabel,
        waiting: r.waiting, hours, flag: slaFlag(hours), description: r.description };
    });
    res.render('internal-custom-tests', { rows, notice: req.query.notice || '', error: req.query.error || '' });
  } catch (error) {
    console.error('Error loading custom tests:', error);
    res.status(500).send('Server error');
  }
});

// Reddit Replies: F5Bot alerts with AI draft replies. Kent reads the thread and posts by hand; nothing here posts anywhere.
const redditAlerts = () => require('../services/redditAlerts');
router.get('/reddit-replies', async (req, res) => {
  try {
    const q = await redditAlerts().listQueue();
    res.render('internal-reddit-replies', { ...q, notes: await redditAlerts().listNotes(), notice: req.query.notice || '', alias: redditAlerts().ALIAS, hasKey: Boolean(process.env.ANTHROPIC_API_KEY), draftsOn: redditAlerts().draftsOn(), dailyLimit: redditAlerts().DAILY_DRAFTS });
  } catch (error) {
    console.error('Error loading Reddit replies:', error);
    res.status(500).send('Server error');
  }
});
router.post('/reddit-replies/paste', async (req, res) => {
  try {
    const a = await redditAlerts().addPasted(req.body || {});
    res.redirect(`/reddit-replies?notice=${encodeURIComponent(a ? 'Added.' : 'Paste the post or comment text first.')}`);
  } catch (error) {
    console.error('Error adding pasted Reddit text:', error);
    res.redirect(`/reddit-replies?notice=${encodeURIComponent('Could not add that one.')}`);
  }
});
router.post('/reddit-replies/notes', async (req, res) => {
  try {
    const saved = await redditAlerts().saveNote(req.body.subreddit, req.body.notes);
    res.redirect(`/reddit-replies?notice=${encodeURIComponent(saved ? 'Notes saved.' : 'Enter a subreddit name.')}`);
  } catch (error) {
    console.error('Error saving subreddit notes:', error);
    res.redirect(`/reddit-replies?notice=${encodeURIComponent('Could not save the notes.')}`);
  }
});
router.post('/reddit-replies/:id/:action', async (req, res) => {
  try {
    const { id, action } = req.params;
    if (!/^[0-9a-f]{24}$/i.test(id)) return res.status(404).send('Not found');
    let msg = 'Done.';
    if (action === 'redraft') {
      const r = await redditAlerts().redraft(id);
      msg = r && r.skipped === 'off' ? 'Drafts are switched off.' : r && r.ok ? 'New drafts written.' : (r && r.skipped === 'daily limit' ? 'Daily draft limit reached. Try tomorrow.' : 'Could not write drafts right now.');
    } else if (['posted', 'skipped', 'restore', 'done'].includes(action)) await redditAlerts().setStatus(id, action);
    else return res.status(404).send('Not found');
    res.redirect(`/reddit-replies?notice=${encodeURIComponent(msg)}`);
  } catch (error) {
    console.error('Error updating Reddit reply:', error);
    res.status(500).send('Server error');
  }
});

// Manager references wait here until staff approve them; only then can recruiters with access see them.
router.get('/reference-reviews', async (req, res) => {
  try {
    const refs = require('../services/references');
    const Candidate = require('../models/Candidate');
    const list = await refs.pendingItems();
    const rows = [];
    for (const r of list) {
      const cand = await Candidate.findById(r.candidateId).select('firstName lastName');
      rows.push({ ...r, candidate: cand ? `${cand.firstName} ${cand.lastName || ''}`.trim() : 'Unknown', candidateId: String(r.candidateId) });
    }
    res.render('internal-reference-reviews', { rows, notice: req.query.notice || '' });
  } catch (error) {
    console.error('Error loading reference reviews:', error);
    res.status(500).send('Server error');
  }
});

router.post('/reference-reviews/:id/:decision', async (req, res) => {
  try {
    if (!/^[0-9a-f]{24}$/i.test(req.params.id) || !['approve', 'reject'].includes(req.params.decision)) return res.status(404).send('Not found');
    await require('../services/references').review(req.params.id, req.params.decision);
    res.redirect(`/reference-reviews?notice=${encodeURIComponent(req.params.decision === 'approve' ? 'Approved. Recruiters with access can see it now.' : 'Rejected. It stays hidden.')}`);
  } catch (error) {
    console.error('Error reviewing reference:', error);
    res.status(500).send('Server error');
  }
});

router.post('/custom-tests/:id/dismiss', async (req, res) => {
  try {
    if (!/^[0-9a-f]{24}$/i.test(req.params.id)) return res.status(404).send('Not found');
    const posting = await require('../models/JobPosting').findById(req.params.id);
    if (!posting) return res.status(404).send('Not found');
    await require('../services/roleTests').dismiss(posting);
    res.redirect(`/custom-tests?notice=${encodeURIComponent('Removed from the list. No test will be built for that posting.')}`);
  } catch (error) {
    console.error('Error dismissing custom test:', error);
    res.redirect(`/custom-tests?error=${encodeURIComponent('Could not remove that one.')}`);
  }
});

router.post('/custom-tests/:id', async (req, res) => {
  try {
    if (!/^[0-9a-f]{24}$/i.test(req.params.id)) return res.status(404).send('Not found');
    const posting = await require('../models/JobPosting').findById(req.params.id);
    if (!posting) return res.status(404).send('Not found');
    const out = await require('../services/roleTests').attach(posting, req.body.testRef);
    res.redirect(`/custom-tests?notice=${encodeURIComponent(`Saved. ${out.released} applicant${out.released === 1 ? '' : 's'} sent the test.`)}`);
  } catch (error) {
    if (error.code === 'bad_ref' || error.code === 'not_found') return res.redirect(`/custom-tests?error=${encodeURIComponent(error.message)}`);
    console.error('Error saving custom test:', error);
    res.redirect(`/custom-tests?error=${encodeURIComponent('Could not save that test: ' + (error.message || 'unknown error').slice(0, 120))}`);
  }
});

// Skills candidates have asked to be tested on, most-requested first. Tests are built by hand in
// CoderByte, so this is the build queue.
router.get('/skill-requests', async (req, res) => {
  try {
    const rows = await SkillRequest.aggregate([
      { $group: { _id: '$key', skill: { $first: '$skill' }, count: { $sum: 1 }, latest: { $max: '$createdAt' },
          statuses: { $addToSet: '$status' },
          oldestOpen: { $min: { $cond: [{ $in: ['$status', ['requested', 'building']] }, '$createdAt', null] } } } },
      { $sort: { count: -1, latest: -1 } }
    ]);
    const label = (st) => (st.includes('ready') && st.length === 1 ? 'ready' : st.includes('building') ? 'building' : st.includes('declined') && st.length === 1 ? 'declined' : 'requested');
    const { businessHoursSince, slaFlag } = require('../utils/businessTime');
    const shaped = rows.map((r) => {
      const waiting = r.oldestOpen ? businessHoursSince(r.oldestOpen) : null;
      return { ...r, status: label(r.statuses), waiting, flag: waiting === null ? null : slaFlag(waiting) };
    });
    // Waiting requests first, oldest at the top; finished ones sink to the bottom.
    shaped.sort((a, b) => (a.waiting === null) - (b.waiting === null) || (b.waiting || 0) - (a.waiting || 0) || b.count - a.count);
    res.render('internal-skill-requests', { rows: shaped });
  } catch (error) {
    console.error('Error loading skill requests:', error);
    res.status(500).send('Server error');
  }
});

// Things members typed that our fixed catalogs lack (certifications candidates saved, job titles recruiters
// could not find), most-requested first. Adding an item = add a line to src/content/certCatalog.js or
// src/content/jobTitles.js; "Mark added" here only clears it from the list.
router.get('/hire-review', async (req, res) => {
  try {
    res.render('internal-hire-review', { rows: await require('../services/hireReview').listHireReviews() });
  } catch (error) {
    console.error('Error loading hire review:', error);
    res.status(500).send('Server error');
  }
});

router.post('/hire-review/:id/clear', async (req, res) => {
  try {
    if (!/^[0-9a-f]{24}$/i.test(req.params.id)) return res.status(404).send('Not found');
    await require('../services/hireReview').clearFlag(req.params.id);
    res.redirect('/hire-review');
  } catch (error) {
    console.error('Error clearing hire review flag:', error);
    res.status(500).send('Server error');
  }
});

// Extension Review: recruiters asking for a second (or later) extension, plus extended postings in their last 10 days.
// Approve to give another 60 days. Deny with a plain reason; the recruiter is told it. No decision means it closes on its date.
router.get('/extension-review', async (req, res) => {
  try {
    const rules = require('../content/extensionReasons');
    const ext = require('../services/postingExtension');
    const rows = await ext.reviewQueue();
    res.render('internal-extension-review', { rows, denyReasons: rules.DENY_REASONS, reasonLabel: ext.reasonLabel, error: req.query.error || '' });
  } catch (error) {
    console.error('Error loading extension review:', error);
    res.status(500).send('Server error');
  }
});

async function decideExtension(req, res, action) {
  try {
    if (!/^[0-9a-f]{24}$/i.test(req.params.id)) return res.status(404).send('Not found');
    const JobPosting = require('../models/JobPosting');
    const Recruiter = require('../models/Recruiter');
    const ext = require('../services/postingExtension');
    const mail = require('../services/emailService');
    const posting = await JobPosting.findById(req.params.id);
    if (!posting) return res.status(404).send('Not found');
    const result = action === 'approve'
      ? await ext.approveExtension(posting)
      : await ext.denyExtension(posting, { denyReason: String(req.body.denyReason || ''), denyNote: req.body.denyNote });
    if (result.error) return res.redirect('/extension-review?error=' + encodeURIComponent(result.error));
    const recruiter = await Recruiter.findById(posting.recruiterId);
    if (recruiter && recruiter.email) {
      mail.sendExtensionDecisionEmail(recruiter, posting, { approved: action === 'approve', text: result.text })
        .catch((e) => console.error('Extension decision email failed:', e.message));
    }
    res.redirect('/extension-review');
  } catch (error) {
    console.error('Error deciding extension:', error);
    res.status(500).send('Server error');
  }
}
router.post('/extension-review/:id/approve', (req, res) => decideExtension(req, res, 'approve'));
router.post('/extension-review/:id/deny', (req, res) => decideExtension(req, res, 'deny'));

router.get('/catalog-requests', async (req, res) => {
  try {
    const CatalogRequest = require('../models/CatalogRequest');
    const rows = await CatalogRequest.aggregate([
      { $group: { _id: { kind: '$kind', key: '$key' }, name: { $first: '$name' }, detail: { $first: '$detail' }, count: { $sum: 1 },
          latest: { $max: '$createdAt' }, statuses: { $addToSet: '$status' } } },
      { $sort: { count: -1, latest: -1 } }
    ]);
    const shaped = rows.map((r) => ({
      kind: r._id.kind, key: r._id.key, name: r.name, detail: r.detail, count: r.count, latest: r.latest,
      status: r.statuses.includes('requested') ? 'requested' : r.statuses.includes('added') ? 'added' : 'declined',
    }));
    shaped.sort((a, b) => (a.status === 'requested' ? 0 : 1) - (b.status === 'requested' ? 0 : 1) || b.count - a.count);
    res.render('internal-catalog-requests', { rows: shaped });
  } catch (error) {
    console.error('Error loading catalog requests:', error);
    res.status(500).send('Server error');
  }
});

router.post('/catalog-requests/status', async (req, res) => {
  try {
    const CatalogRequest = require('../models/CatalogRequest');
    const { kind, key, status } = req.body;
    if (!['requested', 'added', 'declined'].includes(status) || !['certification', 'job_title'].includes(kind)) return res.status(400).send('Invalid request.');
    await CatalogRequest.updateMany({ kind, key }, { $set: { status } });
    res.redirect('/catalog-requests');
  } catch (error) {
    console.error('Error updating catalog requests:', error);
    res.status(500).send('Server error');
  }
});

// What visitors asked the /ask assistant, newest first, with today's spend.
router.get('/chat-logs', async (req, res) => {
  try {
    const ChatLog = require('../models/ChatLog');
    const { DAILY_CAP_USD } = require('../services/chatAssistant');
    const onlyGaps = req.query.gaps === '1';
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [rows, spend, total] = await Promise.all([
      ChatLog.find(onlyGaps ? { $or: [{ noAnswer: true }, { failed: true }] } : {}).sort({ createdAt: -1 }).limit(300).lean(),
      ChatLog.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: null, cost: { $sum: '$costUsd' }, n: { $sum: 1 } } }]),
      ChatLog.countDocuments({}),
    ]);
    res.render('internal-chat-logs', {
      rows, onlyGaps, total,
      spent24h: spend[0] ? spend[0].cost : 0,
      count24h: spend[0] ? spend[0].n : 0,
      cap: DAILY_CAP_USD,
    });
  } catch (error) {
    console.error('Error loading chat logs:', error);
    res.status(500).send('Server error');
  }
});

// Who outside the US asked to hear if we open in their country (the "Not in the US?" box).
router.get('/outside-us', async (req, res) => {
  try {
    const OutsideInterest = require('../models/OutsideInterest');
    const [rows, byCountry] = await Promise.all([
      OutsideInterest.find({}).sort({ createdAt: -1 }).limit(500).lean(),
      OutsideInterest.aggregate([
        { $group: { _id: { $toLower: '$country' }, n: { $sum: 1 }, shown: { $first: '$country' } } },
        { $sort: { n: -1 } }, { $limit: 50 }
      ])
    ]);
    res.render('internal-outside-us', { rows, byCountry: byCountry.map((c) => ({ country: c.shown, n: c.n })), total: rows.length });
  } catch (error) {
    console.error('Error loading outside-US interest:', error);
    res.status(500).send('Server error');
  }
});

// Job-title test credits: recruiters get a monthly allowance (TEST_CREDITS_PER_MONTH); staff can top one up.
// Billing at a glance: members by status, founding spots, payment trouble and cancellations.
router.get('/billing-overview', async (req, res) => {
  try {
    res.render('internal-billing', { data: await require('../services/billingOverview').load(), enabled: require('../config/billing').enabled() });
  } catch (error) {
    console.error('Error loading billing overview:', error);
    res.status(500).send('Server error');
  }
});

// Where visitors and signups come from (tagged links).
router.get('/sources', async (req, res) => {
  try {
    res.render('internal-sources', { data: await require('../services/sources').overview() });
  } catch (error) {
    console.error('Error loading link sources:', error);
    res.status(500).send('Server error');
  }
});

router.get('/test-credits', async (req, res) => {
  try {
    const TestRequest = require('../models/TestRequest');
    const Recruiter = require('../models/Recruiter');
    const testRequests = require('../services/testRequests');
    await testRequests.expireOverdue();
    const recent = await TestRequest.find({}).sort({ sentAt: -1 }).limit(40);
    const rec = new Map((await Recruiter.find({ _id: { $in: recent.map((r) => r.recruiterId) } })).map((r) => [String(r._id), r]));
    const cand = new Map((await require('../models/Candidate').find({ _id: { $in: recent.map((r) => r.candidateId) } })).map((c) => [String(c._id), c]));
    res.render('internal-test-credits', {
      perMonth: testRequests.monthlyCredits(),
      notice: req.query.notice || null,
      recent: recent.map((r) => ({ status: r.status, assessmentId: r.assessmentId, sentAt: r.sentAt,
        recruiter: rec.get(String(r.recruiterId)) ? rec.get(String(r.recruiterId)).email : '?',
        candidate: cand.get(String(r.candidateId)) ? `${cand.get(String(r.candidateId)).firstName} ${cand.get(String(r.candidateId)).lastName || ''}`.trim() : '?' }))
    });
  } catch (error) {
    console.error('Error loading test credits:', error);
    res.status(500).send('Server error');
  }
});

router.get('/invites', async (req, res) => {
  try {
    const FoundingInvite = require('../models/FoundingInvite');
    const Recruiter = require('../models/Recruiter');
    const freeYear = require('../services/freeYear');
    const invites = require('../services/foundingInvites');
    const recruiterBilling = require('../services/recruiterBilling');
    const rows = await FoundingInvite.find({}).sort({ createdAt: -1 }).limit(200);
    const taken = (await recruiterBilling.waveCounts())[1] || 0;
    const fyList = await Recruiter.find({ 'billing.freeYear.status': { $in: ['ok', 'warned', 'awarded', 'ended'] } }).sort({ 'billing.freeYear.startedAt': -1 }).limit(120);
    const free = [];
    for (const r of fyList) {
      const fy = r.billing.freeYear;
      const c = fy.status === 'ended' ? null : await freeYear.countsFor(r);
      free.push({ id: String(r._id), email: r.email, name: `${r.firstName} ${r.lastName || ''}`.trim(), status: fy.status, model: fy.model || null, startedAt: fy.startedAt, trialEnd: fy.trialEnd, cureBy: fy.cureBy,
        awardedAt: fy.awardedAt, flaggedAt: fy.flaggedAt, reason: fy.reason, endedReason: fy.endedReason, posted: c ? c.posted : null, maintained: c ? c.maintained : null });
    }
    const row = (i) => ({ id: String(i._id), status: i.status, source: i.source, code: i.code, link: i.code ? invites.joinUrl(i.code) : '', note: i.note, name: i.name, email: i.email,
      company: i.company, about: i.about, createdAt: i.createdAt, redeemedAt: i.redeemedAt });
    res.render('internal-invites', {
      notice: req.query.notice || null, taken, size: 100,
      requests: rows.filter((i) => i.status === 'requested').map(row),
      open: rows.filter((i) => i.status === 'open').map(row),
      used: rows.filter((i) => ['redeemed', 'revoked', 'declined'].includes(i.status)).map(row),
      free,
    });
  } catch (error) {
    console.error('Error loading invites:', error);
    res.status(500).send('Server error');
  }
});

router.post('/invites/new', async (req, res) => {
  try {
    await require('../services/foundingInvites').createForStaff({ note: req.body.note, email: req.body.email });
    res.redirect('/invites?notice=made');
  } catch (error) {
    console.error('Error making invite:', error);
    res.status(500).send('Server error');
  }
});

router.post('/invites/:id/:action(approve|decline|revoke)', async (req, res) => {
  try {
    const invites = require('../services/foundingInvites');
    if (req.params.action === 'approve') await invites.approve(req.params.id, require('../services/emailService'));
    else if (req.params.action === 'decline') await invites.decline(req.params.id);
    else await invites.revoke(req.params.id);
    res.redirect('/invites?notice=done');
  } catch (error) {
    if (error.code === 'closed') return res.redirect('/invites?notice=closed');
    console.error('Error deciding invite:', error);
    res.status(500).send('Server error');
  }
});

// Jobs whose recruiter ticked "let PreCheckd share this on LinkedIn".
router.get('/linkedin-shares', async (req, res) => {
  try {
    const q = await require('../services/linkedInShares').queue();
    res.render('internal-linkedin-shares', { notice: req.query.notice || null, waiting: q.waiting, done: q.done });
  } catch (error) {
    console.error('Error loading LinkedIn shares:', error);
    res.status(500).send('Server error');
  }
});

router.post('/linkedin-shares/:id/shared', async (req, res) => {
  try {
    const r = await require('../services/linkedInShares').markShared(req.params.id, require('../services/emailService'));
    res.redirect(`/linkedin-shares?notice=${r.ok ? 'done' : 'gone'}`);
  } catch (error) {
    console.error('Error marking LinkedIn share:', error);
    res.status(500).send('Server error');
  }
});

router.get('/credit-requests', async (req, res) => {
  try {
    const CreditRequest = require('../models/CreditRequest');
    const Candidate = require('../models/Candidate');
    const list = await CreditRequest.find({}).sort({ status: 1, createdAt: -1 }).limit(60);
    const Recruiter = require('../models/Recruiter');
    const cands = new Map((await Candidate.find({ _id: { $in: list.map((r) => r.candidateId).filter(Boolean) } })).map((c) => [String(c._id), c]));
    const recs = new Map((await Recruiter.find({ _id: { $in: list.map((r) => r.recruiterId).filter(Boolean) } })).map((c) => [String(c._id), c]));
    res.render('internal-credit-requests', {
      notice: req.query.notice || null,
      list: list.map((r) => { const c = r.recruiterId ? recs.get(String(r.recruiterId)) : cands.get(String(r.candidateId)); return { id: String(r._id), amount: r.amount, reason: r.reason, status: r.status,
        kind: r.recruiterId ? 'Recruiter' : 'Candidate',
        grantedAmount: r.grantedAmount, staffNote: r.staffNote, createdAt: r.createdAt, who: c ? `${c.firstName} ${c.lastName || ''}`.trim() + ' · ' + c.email : '?' }; })
    });
  } catch (error) {
    console.error('Error loading credit requests:', error);
    res.status(500).send('Server error');
  }
});

router.post('/credit-requests/:id', async (req, res) => {
  try {
    await require('../services/candidateCredits').decide(req.params.id, { grant: req.body.decision === 'decline' ? 0 : req.body.grant, note: req.body.note });
    res.redirect('/credit-requests?notice=done');
  } catch (error) {
    if (error.code === 'closed') return res.redirect('/credit-requests?notice=closed');
    console.error('Error deciding credit request:', error);
    res.status(500).send('Server error');
  }
});

router.post('/test-credits/grant', async (req, res) => {
  try {
    const Recruiter = require('../models/Recruiter');
    const recruiter = await Recruiter.findOne({ email: String(req.body.email || '').trim().toLowerCase() });
    if (!recruiter) return res.redirect('/test-credits?notice=norecruiter');
    await require('../services/testRequests').grantCredits(recruiter, req.body.amount);
    res.redirect('/test-credits?notice=granted');
  } catch (error) {
    if (error.code === 'invalid') return res.redirect('/test-credits?notice=invalid');
    console.error('Error granting test credits:', error);
    res.status(500).send('Server error');
  }
});

// ---- Verification cases (employment and education) ------------------------------------------------------
// The routine and its wording live in services/verificationCases.js. Staff start a case from a candidate's
// verify screen; this queue shows what needs doing today.
router.post('/verify/:candidateId/case', async (req, res) => {
  try {
    const vc = require('../services/verificationCases');
    const candidate = await Candidate.findById(req.params.candidateId);
    if (!candidate) return res.status(404).send('Candidate not found.');
    if (!require('../services/verificationReady').isReady(candidate).ready) return res.redirect(`/verify/${req.params.candidateId}?case=not_ready`);
    const created = await vc.start(candidate, req.body.category, Number(req.body.index), {
      name: req.body.contactName, email: req.body.contactEmail, phone: req.body.contactPhone
    });
    res.redirect(`/verification-cases/${created._id}`);
  } catch (error) {
    if (['no_entry', 'already_verified', 'exists', 'bad_email', 'on_hold'].includes(error.code)) {
      return res.redirect(`/verify/${req.params.candidateId}?case=${error.code}`);
    }
    console.error('Error starting verification case:', error);
    res.status(500).send('Server error');
  }
});

// ---- School directory: upload the CSV from scripts/scrape-schools.js ----
const schoolImportJob = { running: false, total: 0, done: 0, counts: null, error: null, startedAt: null };

router.get('/schools', async (req, res) => {
  try {
    const School = require('../models/School');
    const rows = await School.aggregate([{ $group: { _id: '$emailStatus', n: { $sum: 1 } } }]);
    const by = Object.fromEntries(rows.map((r) => [r._id, r.n]));
    const research = await School.find({ emailStatus: 'needs_research' }).sort({ name: 1 }).limit(50).select('name domain notes registrarPhone');
    res.render('internal-schools', { pageTitle: 'School directory | PreCheckd', by, research, job: schoolImportJob });
  } catch (error) {
    console.error('Error loading school directory:', error);
    res.status(500).send('Server error');
  }
});

router.get('/schools/import/status', (req, res) => res.json(schoolImportJob));

// The CSV arrives as the raw request body (the page reads the file in the browser). The import runs in the background
// because a few thousand DNS lookups take longer than a web request should.
router.post('/schools/import', express.text({ type: '*/*', limit: '15mb' }), (req, res) => {
  if (schoolImportJob.running) return res.status(409).json({ error: 'An import is already running.' });
  const rows = require('../utils/csv').parse(typeof req.body === 'string' ? req.body : '');
  if (!rows.length || !('name' in rows[0])) return res.status(400).json({ error: 'That file has no rows, or no "name" column.' });
  Object.assign(schoolImportJob, { running: true, total: rows.length, done: 0, counts: null, error: null, startedAt: new Date() });
  require('../services/schoolImport').importRows(rows, { onProgress: (d) => { schoolImportJob.done = d; } })
    .then((counts) => { schoolImportJob.counts = counts; })
    .catch((e) => { console.error('School import failed:', e); schoolImportJob.error = e.message; })
    .finally(() => { schoolImportJob.running = false; });
  res.json({ started: true, total: rows.length });
});

router.get('/verification-cases', async (req, res) => {
  try {
    const vc = require('../services/verificationCases');
    const VerificationCase = require('../models/VerificationCase');
    const cases = await VerificationCase.find({ status: { $in: ['outreach', 'with_candidate'] } });
    const cands = new Map((await Candidate.find({ _id: { $in: cases.map((c) => c.candidateId) } })).map((c) => [String(c._id), c]));
    const rank = { reply: 0, call: 1, contact: 2, wait: 3 };
    const ready = require('../services/verificationReady');
    const rows = cases.map((c) => {
      const cand = cands.get(String(c.candidateId));
      return { id: c._id, candidateId: String(c.candidateId), candidate: cand ? `${cand.firstName} ${cand.lastName || ''}`.trim() : '?', kind: c.category === 'workHistory' ? 'Employment' : 'Education',
        subject: c.subject, detail: c.detail, day: vc.dayOf(c), status: c.status, action: vc.nextAction(c),
        dates: c.dates || '', age: ready.ageLabel(c.dates), year: ready.endYear(c.dates) };
    }).sort((a, b) => rank[a.action.kind] - rank[b.action.kind] || (b.year || 0) - (a.year || 0) || b.day - a.day);
    const closed = await VerificationCase.find({ status: { $in: ['verified', 'unable'] } }).sort({ closedAt: -1 }).limit(15);
    res.render('internal-verification-cases', {
      rows, openDay: vc.OPEN_DAY, conduct: await staffNotes.conductIds('candidate', cases.map((c) => c.candidateId)),
      closed: closed.map((c) => ({ id: c._id, subject: c.subject, status: c.status, closedAt: c.closedAt }))
    });
  } catch (error) {
    console.error('Error loading verification cases:', error);
    res.status(500).send('Server error');
  }
});

router.get('/verification-cases/:id', async (req, res) => {
  try {
    const vc = require('../services/verificationCases');
    const VerificationCase = require('../models/VerificationCase');
    const c = await VerificationCase.findById(req.params.id).catch(() => null);
    if (!c) return res.status(404).send('Case not found.');
    const candidate = await Candidate.findById(c.candidateId);
    const messages = await Message.find({ verificationCaseId: c._id }).sort({ sentAt: 1 });
    await Message.updateMany({ verificationCaseId: c._id, recipientType: 'system', readAt: null }, { readAt: new Date() });
    const school = c.schoolId ? await require('../models/School').findById(c.schoolId).catch(() => null) : null;
    res.render('internal-verification-case', {
      c, candidate, school, messages, day: vc.dayOf(c), action: vc.nextAction(c), openDay: vc.OPEN_DAY,
      isFreeMailContact: require('../services/jobContacts').isFreeMail(c.contact && c.contact.email),
      outcomes: vc.OUTCOMES, notice: req.query.notice || null,
      notes: staffNotes.asItems(await staffNotes.forSubject('candidate', c.candidateId, { caseId: c._id })),
      noteKinds: staffNotes.KINDS, noteOutcomes: staffNotes.OUTCOMES,
      noteMsg: noteFlash(req.query.note), noteSaved: req.query.note === 'saved',
      conduct: candidate ? (await staffNotes.conductIds('candidate', [candidate._id])).has(String(candidate._id)) : false,
      retention: vc.retentionPhrase(),
      asks: { open: vc.TEXT.open(c), docs: vc.TEXT.docs(c) }
    });
  } catch (error) {
    console.error('Error loading verification case:', error);
    res.status(500).send('Server error');
  }
});

// Streams one attached document. Staff only; always downloaded, never rendered in the page.
router.get('/verification-cases/:id/file/:messageId/:index', async (req, res) => {
  try {
    const f = await require('../services/verificationCases').fileFor(req.params.id, req.params.messageId, req.params.index);
    if (!f) return res.status(404).send('File not found.');
    const obj = await require('../utils/s3Upload').getPrivateObject(f.key);
    res.set({
      'Content-Type': f.mime,
      'Content-Disposition': `attachment; filename="${f.name.replace(/"/g, '')}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store'
    });
    if (obj.body && typeof obj.body.pipe === 'function') obj.body.pipe(res); else res.send(obj.body);
  } catch (error) {
    console.error('Error opening verification file:', error);
    res.status(500).send('Server error');
  }
});

router.post('/verification-cases/:id/file/:messageId/:index/delete', async (req, res) => {
  try {
    const VerificationCase = require('../models/VerificationCase');
    const c = await VerificationCase.findById(req.params.id).catch(() => null);
    if (!c) return res.status(404).send('Case not found.');
    try { await require('../services/verificationCases').deleteFile(c, req.params.messageId, req.params.index); }
    catch (e) { if (e.code === 'not_found') return res.status(404).send('File not found.'); throw e; }
    res.redirect(`/verification-cases/${c._id}?notice=filedeleted`);
  } catch (error) {
    console.error('Error deleting verification file:', error);
    res.status(500).send('Server error');
  }
});

router.post('/verification-cases/:id/:action', async (req, res) => {
  try {
    const vc = require('../services/verificationCases');
    const VerificationCase = require('../models/VerificationCase');
    const c = await VerificationCase.findById(req.params.id).catch(() => null);
    if (!c) return res.status(404).send('Case not found.');
    const back = (n) => res.redirect(`/verification-cases/${c._id}${n ? `?notice=${n}` : ''}`);
    try {
      switch (req.params.action) {
        case 'contact': await vc.saveContact(c, { name: req.body.contactName, email: req.body.contactEmail, phone: req.body.contactPhone }); return back('saved');
        case 'confirm-contact': await vc.confirmContact(c); return back('saved');
        case 'approve-claims': await vc.approveClaims(c); return back('claimsapproved');
        case 'call': await vc.logCall(c, req.body.outcome); return back('logged');
        case 'note': await staffNotes.add({ subjectType: 'candidate', subjectId: c.candidateId, caseId: c._id, kind: 'note', text: req.body.note }); return back('noted');
        case 'open': await vc.openNow(c); return back('opened');
        case 'reply': await vc.staffReply(c, req.body.body); return back('sent');
        case 'hold': await vc.setLegalHold(c, true, req.body.reason); return back('held');
        case 'release': await vc.setLegalHold(c, false); return back('released');
        case 'verified': case 'unable': await vc.resolve(c, req.params.action, req.body.via); return back('closed');
        default: return res.status(400).send('Unknown action.');
      }
    } catch (e) {
      if (['bad_email', 'invalid', 'empty', 'closed', 'long'].includes(e.code)) return back(e.code);
      throw e;
    }
  } catch (error) {
    console.error('Error updating verification case:', error);
    res.status(500).send('Server error');
  }
});

// ---- Staff notes: running notes on a candidate, a recruiter or a case (staff only; deleted with the account) ----
const safeBack = (v, fallback) => (typeof v === 'string' && /^\/(?!\/)[^\s]*$/.test(v) ? v : fallback);
const noteFlash = (code) => (code ? (staffNotes.MESSAGES[code] || '') : '');

router.post('/notes', async (req, res) => {
  const back = safeBack(req.body.redirectTo, '/notes');
  const go = (code) => res.redirect(back + (back.includes('?') ? '&' : '?') + 'note=' + code + '#notes');
  try {
    await staffNotes.add({ subjectType: req.body.subjectType, subjectId: req.body.subjectId, caseId: req.body.caseId || null, kind: req.body.kind, outcome: req.body.outcome, text: req.body.text });
    go('saved');
  } catch (error) {
    if (['subject', 'kind', 'empty', 'long', 'outcome'].includes(error.code)) return go(error.code);
    if (error.name === 'CastError') return go('subject');
    console.error('Error saving staff note:', error);
    res.status(500).send('Server error');
  }
});

// Find notes and accounts. q matches note text and names, emails and companies; kind narrows to note, call or conduct.
router.get('/notes', async (req, res) => {
  try {
    const q = String(req.query.q || '').slice(0, 100); const kind = String(req.query.kind || '');
    res.render('internal-notes', { q, kind, kinds: staffNotes.KINDS, outcomes: staffNotes.OUTCOMES, result: await staffNotes.search({ q, kind }) });
  } catch (error) {
    console.error('Error loading staff notes:', error);
    res.status(500).send('Server error');
  }
});

// Every candidate and recruiter in one list (services/peopleList.js). Staff tests and fraud-report stubs are hidden unless asked for.
// Dismiss a stalled signup from the New members list, or put it back.
router.post('/new-members/:type(candidate|recruiter)/:id/:action(dismiss|restore)', async (req, res) => {
  try {
    await require('../services/newMembers').setDismissed(req.params.type, req.params.id, req.params.action === 'dismiss');
    res.redirect('/#new-members');
  } catch (error) {
    if (error && error.name === 'CastError') return res.status(404).send('Account not found.');
    console.error('Error dismissing signup:', error);
    res.status(500).send('Server error');
  }
});

router.get('/people', async (req, res) => {
  try {
    const pl = require('../services/peopleList');
    const f = {
      q: String(req.query.q || '').slice(0, 100),
      kind: pl.KINDS.includes(req.query.kind) ? req.query.kind : 'all',
      status: pl.STATUSES.includes(req.query.status) ? req.query.status : 'all',
      source: String(req.query.source || '').slice(0, 60),
      showHidden: req.query.hidden === 'show',
      page: req.query.page,
    };
    res.render('internal-people', { f, result: await pl.listPeople(f), newMembersHelpers: require('../services/newMembers') });
  } catch (error) {
    console.error('Error loading people list:', error);
    res.status(500).send('Server error');
  }
});

// One account's page: who they are, any conduct flag, and the whole timeline.
router.get('/people/:type(candidate|recruiter)/:id', async (req, res) => {
  try {
    const type = req.params.type;
    const doc = await (type === 'candidate' ? Candidate : Recruiter).findById(req.params.id).catch(() => null);
    if (!doc) return res.status(404).send('Account not found.');
    const items = type === 'candidate' ? await staffNotes.candidateTimeline(doc._id) : staffNotes.asItems(await staffNotes.forSubject('recruiter', doc._id));
    let membershipTools = null;
    if (type === 'candidate') {
      const ext = require('../services/memberExtension');
      const now = new Date();
      const e = ext.eligibility(doc, now);
      const b = doc.billing || {};
      membershipTools = {
        ok: e.ok, kind: e.kind || null, reason: e.ok ? '' : ext.REASONS[e.reason],
        from: e.ok ? e.from : null, previews: ext.previews(doc, now), choices: ext.MONTH_CHOICES,
        history: (b.extensions || []).slice().reverse(),
        msg: { done: 'Time added.', notified: 'Time added and the person was emailed.' }[req.query.ext] || (ext.REASONS[req.query.ext] || ''), msgOk: ['done', 'notified'].includes(req.query.ext),
        checklist: {
          signupDone: require('../services/verificationReady').isReady(doc).ready,
          bio: Boolean(doc.bio && String(doc.bio).trim()),
          video: Boolean(doc.introVideoUrl),
          tests: await SkillResult.countDocuments({ candidateId: doc._id, status: 'completed' })
        }
      };
    }
    res.render('internal-person', { membershipTools, type, doc, items, conductCount: items.filter((i) => i.kind === 'conduct').length, kinds: staffNotes.KINDS, outcomes: staffNotes.OUTCOMES, noteMsg: noteFlash(req.query.note), noteSaved: req.query.note === 'saved' });
  } catch (error) {
    console.error('Error loading person page:', error);
    res.status(500).send('Server error');
  }
});

// Staff adds free time to a candidate's membership (services/memberExtension.js). Candidates only.
router.post('/people/candidate/:id/extend', async (req, res) => {
  const back = (code) => res.redirect(`/people/candidate/${req.params.id}?ext=${code}#membership`);
  try {
    const candidate = await Candidate.findById(req.params.id).catch(() => null);
    if (!candidate) return res.status(404).send('Account not found.');
    const r = await require('../services/memberExtension').extend({ candidate, months: req.body.months, reason: req.body.reason, notify: req.body.notify === 'on' });
    return back(r.notified ? 'notified' : 'done');
  } catch (error) {
    if (error && error.code && require('../services/memberExtension').REASONS[error.code]) return back(error.code);
    console.error('Error adding free time:', error);
    return back('failed');
  }
});

// Mark every open request for a skill as being built, declined, or back to requested. "Ready" is
// set automatically when the test is registered (scripts/coderbyte-seed-catalog.js).
router.post('/skill-requests/status', async (req, res) => {
  try {
    const { key, status } = req.body;
    if (!['requested', 'building', 'declined'].includes(status)) return res.status(400).send('Invalid status.');
    await SkillRequest.updateMany({ key, status: { $ne: 'ready' } }, { $set: { status } });
    res.redirect('/skill-requests');
  } catch (error) {
    console.error('Error updating skill requests:', error);
    res.status(500).send('Server error');
  }
});

// List all candidates who have at least one work/education/certification entry
router.get('/verify', async (req, res) => {
  try {
    // Only candidates who have finished signing up appear here; anyone who has not is on the admin home under New members.
    const candidates = await Candidate.find({
      ...require('../services/verificationReady').readyFilter(),
      $or: [
        { 'workHistory.0': { $exists: true } },
        { 'educationHistory.0': { $exists: true } },
        { 'certifications.0': { $exists: true } }
      ]
    }).sort({ createdAt: -1 });

    res.render('internal-verify-list', { candidates, conduct: await staffNotes.conductIds('candidate', candidates.map((c) => c._id)) });
  } catch (error) {
    console.error('Error loading internal verify list:', error);
    res.status(500).send('Server error');
  }
});

// Detail view for one candidate — shows every entry with a toggle
router.get('/verify/:candidateId', async (req, res) => {
  try {
    const candidate = await Candidate.findById(req.params.candidateId);
    if (!candidate) {
      return res.status(404).send('Candidate not found.');
    }
    const items = await staffNotes.candidateTimeline(candidate._id);
    res.render('internal-verify-detail', { candidate, readiness: require('../services/verificationReady').isReady(candidate), caseNotice: req.query.case || null, items, kinds: staffNotes.KINDS, outcomes: staffNotes.OUTCOMES, noteMsg: noteFlash(req.query.note), noteSaved: req.query.note === 'saved', conductCount: items.filter((i) => i.kind === 'conduct').length });
  } catch (error) {
    console.error('Error loading candidate for internal verify:', error);
    res.status(500).send('Server error');
  }
});

// Toggle a single entry's verified status
router.post('/verify/:candidateId/toggle', async (req, res) => {
  try {
    const { category, index } = req.body;
    const candidate = await Candidate.findById(req.params.candidateId);

    if (!candidate) {
      return res.status(404).send('Candidate not found.');
    }

    const validCategories = ['workHistory', 'educationHistory', 'certifications'];
    if (!validCategories.includes(category)) {
      return res.status(400).send('Invalid category.');
    }

    const entry = candidate[category][index];
    if (!entry) {
      return res.status(400).send('Entry not found at that index.');
    }

    // Marking something verified needs a finished signup. Undoing a verification is always allowed.
    const enrolling = category === 'educationHistory' && req.body.via === 'enrolled';
    if (!entry.verified && !(enrolling && entry.enrollmentVerifiedAt) && !require('../services/verificationReady').isReady(candidate).ready) return res.redirect(`/verify/${candidate._id}?case=not_ready`);
    if (enrolling) {
      // Confirmed as a student, not a graduate: the degree itself stays unverified. Pressing it again undoes it.
      if (entry.verified) return res.redirect(`/verify/${candidate._id}`);
      entry.enrollmentVerifiedAt = entry.enrollmentVerifiedAt ? null : new Date();
    } else {
      entry.verified = !entry.verified;
      entry.verifiedAt = entry.verified ? new Date() : null;
      if (category !== 'certifications') entry.verifiedVia = entry.verified && require('../utils/verificationTags').VIA.includes(req.body.via) ? req.body.via : null;
      if (category === 'educationHistory') entry.enrollmentVerifiedAt = null;
    }

    candidate.markModified(category);
    await candidate.save();
    require('../services/updates').sweepCandidateLater(candidate._id);

    res.redirect(`/verify/${candidate._id}`);
  } catch (error) {
    console.error('Error toggling verification status:', error);
    res.status(500).send('Server error');
  }
});

// Fraud dashboard — lists EVERY reported email/domain, not just ones that
// crossed the threshold. A single, isolated report can be the first sign of
// something that blows up later, so nothing gets hidden from staff; the
// threshold is only used (client-side, via `flagged` below) to highlight
// rows worth looking at first.
router.get('/fraud', async (req, res) => {
  try {
    const flaggedEmails = await FraudReport.aggregate([
      {
        $group: {
          _id: '$reportedEmail',
          reporters: { $addToSet: '$reporterEmail' },
          count: { $sum: 1 },
          latest: { $max: '$createdAt' },
          matchedRecruiterId: { $first: '$matchedRecruiterId' },
        }
      },
      {
        $project: {
          reportedEmail: '$_id',
          distinctReporters: { $size: '$reporters' },
          count: 1,
          latest: 1,
          matchedRecruiterId: 1,
        }
      },
      { $sort: { distinctReporters: -1, latest: -1 } },
    ]);
    flaggedEmails.forEach((item) => {
      item.flagged = item.distinctReporters >= EMAIL_REPORT_THRESHOLD;
    });

    const flaggedDomains = await FraudReport.aggregate([
      { $match: { reportedDomain: { $nin: PUBLIC_EMAIL_DOMAINS, $ne: '' } } },
      {
        $group: {
          _id: '$reportedDomain',
          reporters: { $addToSet: '$reporterEmail' },
          count: { $sum: 1 },
          latest: { $max: '$createdAt' },
        }
      },
      {
        $project: {
          reportedDomain: '$_id',
          distinctReporters: { $size: '$reporters' },
          count: 1,
          latest: 1,
        }
      },
      { $sort: { distinctReporters: -1, latest: -1 } },
    ]);
    flaggedDomains.forEach((item) => {
      item.flagged = item.distinctReporters >= DOMAIN_REPORT_THRESHOLD;
    });

    res.render('internal-fraud-list', {
      flaggedEmails,
      flaggedDomains,
      emailThreshold: EMAIL_REPORT_THRESHOLD,
      domainThreshold: DOMAIN_REPORT_THRESHOLD,
    });
  } catch (error) {
    console.error('Error loading fraud dashboard:', error);
    res.status(500).send('Server error');
  }
});

// Detail view — every individual report against one exact email address
router.get('/fraud/email/:email', async (req, res) => {
  try {
    const reportedEmail = req.params.email.toLowerCase();
    const reports = await FraudReport.find({ reportedEmail })
      .sort({ createdAt: -1 })
      .populate('matchedRecruiterId', 'firstName lastName email slug isIdentityVerified isSuspended');

    // Only an exact-email match actually points at the account behind
    // *this* reported email — a domain match points at a different person
    // at the same company, so suspending from here would hit the wrong
    // account. Find the first report (if any) that's a real exact match.
    const matchedAccount = reports.find((r) => r.matchType === 'email' && r.matchedRecruiterId)?.matchedRecruiterId || null;

    res.render('internal-fraud-detail', {
      targetLabel: reportedEmail,
      targetType: 'email',
      reports,
      matchedAccount,
    });
  } catch (error) {
    console.error('Error loading fraud detail (email):', error);
    res.status(500).send('Server error');
  }
});

// Detail view — every individual report against one domain
router.get('/fraud/domain/:domain', async (req, res) => {
  try {
    const reportedDomain = req.params.domain.toLowerCase();
    const reports = await FraudReport.find({ reportedDomain })
      .sort({ createdAt: -1 })
      .populate('matchedRecruiterId', 'firstName lastName email slug isIdentityVerified isSuspended');

    res.render('internal-fraud-detail', {
      targetLabel: reportedDomain,
      targetType: 'domain',
      reports,
      matchedAccount: null,
    });
  } catch (error) {
    console.error('Error loading fraud detail (domain):', error);
    res.status(500).send('Server error');
  }
});

// Suspend / unsuspend a recruiter account — manual, staff-only, reversible.
// Never automated and never visible to anyone but the recruiter themselves
// (and only indirectly, as a login/profile dead-end) — nothing here is ever
// surfaced publicly as "this account was suspended for fraud."
router.post('/recruiter/:id/suspend', async (req, res) => {
  try {
    const { redirectTo } = req.body;
    await Recruiter.findByIdAndUpdate(req.params.id, {
      isSuspended: true,
      suspendedAt: new Date(),
    });
    res.redirect(redirectTo || '/fraud');
  } catch (error) {
    console.error('Error suspending recruiter account:', error);
    res.status(500).send('Server error');
  }
});

router.post('/recruiter/:id/unsuspend', async (req, res) => {
  try {
    const { redirectTo } = req.body;
    await Recruiter.findByIdAndUpdate(req.params.id, {
      isSuspended: false,
      suspendedAt: null,
    });
    res.redirect(redirectTo || '/fraud');
  } catch (error) {
    console.error('Error unsuspending recruiter account:', error);
    res.status(500).send('Server error');
  }
});

// Dispute inbox — every fraud-dispute thread (the in-platform conversation
// tied to a report via fraudReportId), meant to be checked like an inbox
// rather than relying on an email ping per reply. "Needs attention" means
// the most recent message in the thread came from the recruiter — i.e.
// it's staff's turn to respond. Same definition the landing-page count uses.
router.get('/disputes', async (req, res) => {
  try {
    const threads = await Message.aggregate([
      { $match: { fraudReportId: { $ne: null } } },
      { $sort: { sentAt: -1 } },
      {
        $group: {
          _id: '$fraudReportId',
          latestBody: { $first: '$body' },
          latestSentAt: { $first: '$sentAt' },
          latestSenderType: { $first: '$senderType' },
        }
      },
      { $sort: { latestSentAt: -1 } },
    ]);

    const reports = await FraudReport.find({ _id: { $in: threads.map((t) => t._id) } })
      .populate('matchedRecruiterId', 'firstName lastName email');

    const reportsById = {};
    reports.forEach((r) => { reportsById[r._id.toString()] = r; });

    const threadsForView = threads.map((t) => {
      const report = reportsById[t._id.toString()];
      const recruiter = report?.matchedRecruiterId;
      return {
        fraudReportId: t._id,
        latestBody: t.latestBody,
        latestSentAt: t.latestSentAt,
        needsAttention: t.latestSenderType === 'recruiter',
        recruiterName: recruiter ? `${recruiter.firstName} ${recruiter.lastName || ''}`.trim() : 'Unknown',
        reportedEmail: report ? report.reportedEmail : 'Unknown',
      };
    });

    res.render('internal-disputes-list', { threads: threadsForView });
  } catch (error) {
    console.error('Error loading disputes list:', error);
    res.status(500).send('Server error');
  }
});

// Dispute thread detail — full back-and-forth, plus a reply box so staff
// can respond without leaving the dashboard. Opening it marks the
// recruiter's messages read, same as a normal inbox.
router.get('/disputes/:fraudReportId', async (req, res) => {
  try {
    const { fraudReportId } = req.params;

    const report = await FraudReport.findById(fraudReportId)
      .populate('matchedRecruiterId', 'firstName lastName email');

    if (!report) {
      return res.status(404).send('Report not found.');
    }

    const messages = await Message.find({ fraudReportId }).sort({ sentAt: 1 });

    await Message.updateMany(
      { fraudReportId, recipientType: 'system', readAt: null },
      { readAt: new Date() }
    );

    res.render('internal-dispute-detail', { report, messages, fraudReportId });
  } catch (error) {
    console.error('Error loading dispute thread:', error);
    res.status(500).send('Server error');
  }
});

// Staff reply — sends as the fixed "PreCheckd Trust & Safety" sender,
// lands in the recruiter's normal PreCheckd inbox like any other message.
router.post('/disputes/:fraudReportId/reply', async (req, res) => {
  try {
    const { fraudReportId } = req.params;
    const { body } = req.body;

    if (!body || !body.trim()) {
      return res.status(400).send('Reply body is required.');
    }

    const report = await FraudReport.findById(fraudReportId);
    if (!report || !report.matchedRecruiterId) {
      return res.status(404).send('Report or matched recruiter not found.');
    }

    await Message.create({
      fraudReportId,
      senderType: 'system',
      recipientType: 'recruiter',
      recipientId: report.matchedRecruiterId,
      body: body.trim(),
    });

    res.redirect(`/disputes/${fraudReportId}`);
  } catch (error) {
    console.error('Error replying to dispute thread:', error);
    res.status(500).send('Server error');
  }
});

// Update a single report's status from the detail view
router.post('/fraud/:reportId/status', async (req, res) => {
  try {
    const { status, redirectTo } = req.body;
    const validStatuses = ['pending', 'reviewed', 'dismissed', 'confirmed'];
    if (!validStatuses.includes(status)) {
      return res.status(400).send('Invalid status.');
    }

    await FraudReport.findByIdAndUpdate(req.params.reportId, { status });
    res.redirect(redirectTo || '/fraud');
  } catch (error) {
    console.error('Error updating fraud report status:', error);
    res.status(500).send('Server error');
  }
});

router.safeBack = safeBack;
module.exports = router;