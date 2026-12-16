require('./config/demo').lockDown();
const path = require('path');
const express = require('express');
const expressLayouts = require('express-ejs-layouts');
const helmet = require('helmet');
const morgan = require('morgan');
const session = require('express-session');
const MongoStore = require('connect-mongo').default;

const { assertEnv } = require('./config/env');
const routes = require('./routes');
const webhookRoutes = require('./routes/webhookRoutes');
const recruiterProfileRoutes = require('./routes/recruiter-profile');
const authRoutes = require('./routes/auth');
const candidateRoutes = require('./routes/candidate');
const candidateProfileRoutes = require('./routes/candidate-profile');
const candidateSetupRoutes = require('./routes/candidate-setup');
const candidateEditRoutes = require('./routes/candidate-edit');
const candidateDashboardRoutes = require('./routes/candidate-dashboard');
const recruiterDashboardRoutes = require('./routes/recruiter-dashboard');
const messagesRoutes = require('./routes/messages');
const internalRoutes = require('./routes/internal');
const emailCheckerRoutes = require('./routes/email-checker');
const savedRecruitersRoutes = require('./routes/saved-recruiters');
const certificateRoutes = require('./routes/certificate');
const candidateVideoRoutes = require('./routes/candidate-video');
const candidateWorkAreasRoutes = require('./routes/candidate-work-areas');
const candidateSkillsRoutes = require('./routes/candidate-skills');
const candidateJobPreferencesRoutes = require('./routes/candidate-job-preferences');
const candidateSearchRoutes = require('./routes/candidate-search');
const connectionsRoutes = require('./routes/connections');
const fraudRoutes = require('./routes/fraud');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const Recruiter = require('./models/Recruiter');
const Candidate = require('./models/Candidate');
const Message = require('./models/Message');
const MailMessage = require('./models/MailMessage');
const ConnectionRequest = require('./models/ConnectionRequest');
const FraudReport = require('./models/FraudReport');

assertEnv();

const app = express();

app.set('trust proxy', 1);
app.use(require('./middleware/redirectHosts').redirectHosts());

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.use(expressLayouts);
app.set('layout', 'layouts/main');

app.locals.stripePublishableKey = process.env.STRIPE_PUBLISHABLE_KEY;
app.locals.gaMeasurementId = process.env.GA_MEASUREMENT_ID || null;
app.locals.endReasons = { candidate: require('./content/endReasons').CANDIDATE_REASONS, recruiter: require('./content/endReasons').RECRUITER_REASONS };
app.locals.SKILL_PASS_RATIO = require('./services/skillLevels').PASS_RATIO;

// Referenced again below, where the admin-subdomain routing is set up —
// declared early so this same value can gate the GA tracking snippet in
// the shared layout, keeping internal staff page loads out of the public
// traffic numbers this is meant to measure.
const ADMIN_HOSTNAME = process.env.ADMIN_HOSTNAME || 'admin.precheckd.com';

app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use(express.static(path.join(__dirname, '..', 'public')));
// robots.txt and sitemap.xml. In demo mode the demo guard (further down) serves its own "block everything" robots.txt.
if (!require('./config/demo').enabled()) app.use('/', require('./routes/seo'));
app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-secret-key',
  // The demo keeps its sessions inside its own database (its login may only touch that one). Production is left
  // exactly as it was, so nobody is logged out by this change.
  store: new MongoStore({
    mongoUrl: process.env.MONGODB_URI,
    ...(require('./config/demo').enabled() ? { dbName: process.env.MONGODB_DB_NAME } : {})
  }),
  resave: false,
  saveUninitialized: false,
  cookie: { 
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    maxAge: 30 * 24 * 60 * 60 * 1000
  }
}));

app.use(require('./middleware/demoMode').demoMode());
app.use(require('./services/sources').middleware());
app.use('/go', require('./routes/go'));
// precheckd.com/demo[/<tag>] is the friendly link to the demo; on the demo site itself /demo is its own home page.
if (!require('./config/demo').enabled()) app.use('/demo', require('./routes/go'));

app.use('/webhooks', webhookRoutes);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Resolves who's logged in (for the top nav) plus the three counts that
// drive its badges: unread messages, requests waiting on this user to act,
// and fraud reports (about a recruiter / filed by a candidate).
app.use(async (req, res, next) => {
  res.locals.isAdminHost = req.hostname === ADMIN_HOSTNAME;
  res.locals.currentPath = req.path;
  res.locals.loggedInRecruiterSlug = null;
  res.locals.loggedInCandidateSlug = null;
  res.locals.hasPublicJobs = false;
  res.locals.hasPublicRecruiters = false;
  res.locals.returnToJob = null;
  res.locals.navPhotoUrl = null;
  res.locals.navInitials = '';
  res.locals.navName = '';
  res.locals.commandCenterUnreadCount = 0;
  // Unread mail from verified senders only (the Mail page's left column), so a
  // flood of junk can't make the badge look urgent.
  res.locals.commandCenterMailUnreadCount = 0;
  // Mail the tracker has a pending suggestion for (candidates only).
  res.locals.commandCenterTrackerCount = 0;
  // Recruiter outreach is switched on with OUTREACH_ENABLED=true (after recruiters.precheckd.com is verified in Resend).
  res.locals.outreachEnabled = process.env.OUTREACH_ENABLED === 'true';
  res.locals.commandCenterPendingRequestCount = 0;
  res.locals.commandCenterFraudReportCount = 0;
  res.locals.commandCenterIsClaimAccount = false;
  res.locals.commandCenterIsViewer = false;
  // The Jobs button and "Browse jobs" links only show once a job is open (60-second cache).
  if (req.method === 'GET') res.locals.hasPublicJobs = await require('./services/publicJobs').hasAny();
  if (req.method === 'GET') res.locals.hasPublicRecruiters = await require('./services/publicRecruiters').enough();

  // Set below if a suspended recruiter's session turns up — handled after
  // the try/catch so it doesn't short-circuit the candidate-session check
  // that follows it (same mistake as the claim-account branch above it).
  let destroySuspendedSession = false;

  try {
    if (req.session.recruiterId) {
      const recruiter = await Recruiter.findById(req.session.recruiterId);

      // A suspended account's session dies on its very next request —
      // nothing waits for them to log out or for a token to expire.
      if (recruiter && recruiter.isSuspended) {
        destroySuspendedSession = true;
      } else if (recruiter) {
        res.locals.loggedInRecruiterSlug = recruiter.slug;
        res.locals.navPhotoUrl = recruiter.profilePhotoUrl || null;
        res.locals.navInitials = `${(recruiter.firstName || '?').charAt(0)}${(recruiter.lastName || '').charAt(0)}`.toUpperCase();
        res.locals.navName = [recruiter.firstName, recruiter.lastName].filter(Boolean).join(' ');
        res.locals.commandCenterIsClaimAccount = recruiter.accountTier === 'unverified_claim';
        // A free viewer (a recruiter a candidate invited) stays inside /viewer until they pay; paying makes them a normal account.
        const viewerTier = require('./services/viewerTier');
        await viewerTier.upgradeIfPaid(recruiter);
        req.viewerLimited = viewerTier.isLimited(recruiter);
        res.locals.commandCenterIsViewer = req.viewerLimited;

        res.locals.commandCenterFraudReportCount = await FraudReport.countDocuments({ matchedRecruiterId: recruiter._id });

        // A claim account has no real messages or requests yet — skip
        // those counts rather than show empty/broken badges.
        if (!res.locals.commandCenterIsClaimAccount) {
          const [unreadCount, pendingRequestCount] = await Promise.all([
            Message.countDocuments({ recipientType: 'recruiter', recipientId: req.session.recruiterId, readAt: null }),
            // Only requests waiting on THIS recruiter to act — a request
            // they sent that's still awaiting the candidate's decision
            // isn't something for a badge to nag them about.
            ConnectionRequest.countDocuments({ recruiterId: req.session.recruiterId, status: 'pending', initiatedBy: { $ne: 'recruiter' } })
          ]);
          res.locals.commandCenterUnreadCount = unreadCount;
          res.locals.commandCenterPendingRequestCount = pendingRequestCount;
          // Unread replies to their outreach (outside junk never counts).
          res.locals.commandCenterMailUnreadCount = await MailMessage.countDocuments({
            namespace: 'recruiter', ownerId: req.session.recruiterId, direction: 'in',
            outreachReply: true, flagged: false, deletedAt: null, readAt: null
          });
        }
      }
    }

    if (req.session.candidateId) {
      const candidate = await Candidate.findById(req.session.candidateId);
      if (candidate) {
        res.locals.loggedInCandidateSlug = candidate.slug;
        res.locals.returnToJob = require('./routes/auth').safeJobPath(req.session.returnTo);
        res.locals.navPhotoUrl = candidate.profilePhotoUrl || null;
        res.locals.navInitials = `${(candidate.firstName || '?').charAt(0)}${(candidate.lastName || '').charAt(0)}`.toUpperCase();
        res.locals.navName = [candidate.firstName, candidate.lastName].filter(Boolean).join(' ');

        const [fraudReportCount, unreadCount, pendingConnectionCount, pendingFullAccessCount, mailUnreadCount] = await Promise.all([
          FraudReport.countDocuments({ reporterCandidateId: candidate._id }),
          Message.countDocuments({ recipientType: 'candidate', recipientId: req.session.candidateId, readAt: null }),
          // Only requests waiting on THIS candidate to act — see the
          // identical comment on the recruiter branch above.
          ConnectionRequest.countDocuments({ candidateId: req.session.candidateId, status: 'pending', initiatedBy: { $ne: 'candidate' } }),
          // A recruiter's full-access (video + resume) request is also
          // waiting on this candidate; unanswered ones past their expiry
          // window no longer count.
          ConnectionRequest.countDocuments({
            candidateId: req.session.candidateId,
            status: 'accepted',
            fullAccessStatus: 'requested',
            $or: [{ fullAccessExpiresAt: null }, { fullAccessExpiresAt: { $gt: new Date() } }]
          }),
          MailMessage.countDocuments({
            namespace: 'candidate',
            ownerId: req.session.candidateId,
            direction: 'in',
            senderCheck: 'verified_recruiter',
            flagged: false,
            deletedAt: null,
            readAt: null
          })
        ]);
        res.locals.commandCenterMailUnreadCount = mailUnreadCount;
        res.locals.commandCenterTrackerCount = await MailMessage.countDocuments({
          namespace: 'candidate', ownerId: req.session.candidateId, direction: 'in', deletedAt: null, 'suggestion.action': { $exists: true }, 'suggestion.state': 'pending'
        });
        res.locals.commandCenterFraudReportCount = fraudReportCount;
        res.locals.commandCenterUnreadCount = unreadCount;
        res.locals.commandCenterPendingRequestCount = pendingConnectionCount + pendingFullAccessCount;
      }
    }
    const bellOwner = req.session.candidateId && res.locals.loggedInCandidateSlug
      ? ['candidate', req.session.candidateId]
      : (req.session.recruiterId && res.locals.loggedInRecruiterSlug && !res.locals.commandCenterIsClaimAccount && !res.locals.commandCenterIsViewer ? ['recruiter', req.session.recruiterId] : null);
    if (bellOwner) res.locals.navNotifications = await require('./services/notifications').latestFor(bellOwner[0], bellOwner[1]);
  } catch (error) {
    console.error('Error resolving logged-in nav data:', error);
  }

  if (destroySuspendedSession) {
    return req.session.destroy(() => next());
  }

  next();
});

// The internal dashboard lives on its own subdomain in production — a
// request to admin.precheckd.com is handled entirely by internalRoutes
// (mounted at root, so its own paths read as /login, /fraud, etc. with no
// /internal prefix) and never falls through to the public site's routes.
// Locally there's no custom DNS, so /internal still works as a dev-only
// convenience path — never relied on in production. (ADMIN_HOSTNAME itself
// is declared up near the top of this file, since the GA tracking-snippet
// gate needs it too.)
app.use((req, res, next) => {
  if (req.hostname === ADMIN_HOSTNAME) {
    return internalRoutes(req, res, () => res.status(404).send('Not found'));
  }
  next();
});

if (process.env.NODE_ENV !== 'production') {
  app.use('/internal', internalRoutes);
}

if (require('./config/demo').enabled()) app.use('/', require('./routes/demo'));

app.use(require('./middleware/outcomeGate').outcomeGate({ adminHost: ADMIN_HOSTNAME }));
app.use(require('./middleware/viewerGate').gate);
app.use('/viewer', require('./routes/viewer'));

app.get('/founding-recruiter-landing', (req, res) => {
  res.render('recruiter-landing', { pageTitle: 'PreCheckd - Become a Verified Recruiter', metaDescription: 'Get verified once and stand out to candidates. Founding recruiters lock in a lower price and meet job seekers who have proven their skills.', canonicalUrl: (process.env.PUBLIC_BASE_URL || 'https://precheckd.com').replace(/\/$/, '') + '/recruiter-landing' });
});

app.get('/founding-recruiter', (req, res) => {
  res.render('founding-recruiter', { pageTitle: 'PreCheckd - Founding Recruiter Signup', metaDescription: 'Sign up as a founding recruiter, verify your identity once, and lock in your price.', canonicalUrl: (process.env.PUBLIC_BASE_URL || 'https://precheckd.com').replace(/\/$/, '') + '/founding-recruiter' });
});

app.use('/verify', require('./routes/verify'));
app.use('/achievements', require('./routes/achievements'));
app.use('/candidate', require('./routes/candidate-hire-share'));
app.use('/email', require('./routes/email-preferences'));
app.use('/recruiter', recruiterProfileRoutes);
// Emails link to the candidate's own Skills page; if they are logged out, send them to login and bring them back after.
// Must sit before the other /candidate routers, which answer logged-out visitors with a 403.
app.get('/candidate/:slug/skills', require('./routes/auth').skillsLoginRedirect);
app.use('/candidate', candidateProfileRoutes);
app.use('/candidate', candidateSetupRoutes);
app.use('/candidate', candidateEditRoutes);
app.use('/candidate', certificateRoutes);
app.use('/candidate', candidateVideoRoutes);
app.get('/skills/complete', candidateSkillsRoutes.complete);
app.use('/candidate', candidateSkillsRoutes);
app.use('/candidate', candidateWorkAreasRoutes);
app.use('/candidate', candidateJobPreferencesRoutes);
app.use('/candidate', require('./routes/candidate-job-contacts'));
app.use('/candidate', require('./routes/candidate-references'));
app.use('/candidate', require('./routes/candidate-share'));
app.use('/fraud', fraudRoutes);
app.use('/safety', require('./routes/safety'));
app.use('/notifications', require('./routes/notifications'));
app.use('/signature', require('./routes/signature'));
app.use('/badge', require('./routes/signature').badgeRouter);

const foundingRecruiterRoutes = require('./routes/founding-recruiter');
app.use('/api/founding-recruiter', foundingRecruiterRoutes);
app.use('/api/candidate', candidateRoutes);
app.use('/api/email-checker', emailCheckerRoutes);
app.use('/api/ask-chat', require('./routes/ask-chat'));
app.use('/api/outside-interest', require('./routes/outside-interest'));
app.use('/api/saved-recruiters', savedRecruitersRoutes);
app.use('/recruiter-dashboard', recruiterDashboardRoutes);
app.use('/recruiter-jobs', require('./routes/recruiter-jobs'));
app.use('/', require('./routes/founding-invite'));
app.use('/billing', require('./routes/billing'));
app.use('/candidate-billing', require('./routes/candidate-billing'));
app.use('/account', require('./routes/account-delete'));
app.use('/api/schools', require('./routes/schools'));
app.locals.releaseText = require('./services/releaseAuthorization').TEXT;
app.use('/jobs', require('./routes/jobs'));
app.use('/hire-confirm', require('./routes/hire-confirm'));
app.use('/hire-ack', require('./routes/hire-ack'));
app.use('/confirm-job', require('./routes/job-confirm'));
app.use('/reference', require('./routes/reference-request'));
app.use('/candidate-dashboard', candidateDashboardRoutes);
app.use('/candidate-search', candidateSearchRoutes);
app.use('/connections', connectionsRoutes);
app.use('/messages', messagesRoutes);
app.use('/mail', require('./routes/mail'));
app.use('/tracker', require('./routes/tracker'));
app.use('/outreach', require('./routes/outreach'));
// The public "Is this recruiter real?" page and its limited lookup (no account needed). Not part of the demo.
if (!require('./config/demo').enabled()) app.use('/', require('./routes/public-check'));
app.use('/', authRoutes);
app.use('/', routes);
app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;