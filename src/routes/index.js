const express = require('express');
const router = express.Router();
const Recruiter = require('../models/Recruiter');
const Candidate = require('../models/Candidate');
const { getTickerItems } = require('../services/siteStats');
const BASE = () => (process.env.PUBLIC_BASE_URL || 'https://precheckd.com').replace(/\/$/, '');
const canon = (p) => BASE() + p;

router.get('/', async (req, res) => {
  // Real PreCheckd-wide totals, each hidden until it's big enough to help
  // (see services/siteStats.js). Empty list = no ticker.
  const tickerItems = await getTickerItems();
  res.render('home', {
    pageTitle: 'PreCheckd - Verified Recruiters and Candidates',
    metaDescription: 'PreCheckd verifies recruiters and candidates before they talk. Job seekers see who is really contacting them; recruiters see tested skills instead of resume claims.',
    canonicalUrl: canon('/'),
    tickerItems
  });
});

// The nicer, newer recruiter-landing page (founding-recruiter-landing.ejs —
// built as a proper fragment on the shared main.css design system) used to
// only be reachable via one buried CTA on the recruiter profile page, while
// every actual "Recruiters" link site-wide (nav, footer, homepage) pointed
// at the older, hand-styled standalone page. Rendering it here instead
// means every existing link/bookmark to /recruiter-landing now gets the
// better page, with no URL or link text changes needed anywhere.
// recruiter-landing.ejs is left in place, unused, rather than deleted.
router.get('/recruiter-landing', (req, res) => {
  res.render('recruiter-landing', {
    pageTitle: 'PreCheckd - Become a Verified Recruiter',
    metaDescription: 'Get verified once and stand out to candidates. Founding recruiters lock in a lower price and meet job seekers who have proven their skills.',
    canonicalUrl: canon('/recruiter-landing')
  });
});

router.get('/recruiter-search', async (req, res) => {
  try {
    const recruiters = await Recruiter.find({ isActive: true, isSuspended: { $ne: true } }).sort({ createdAt: -1 });
    res.render('recruiter-search', { recruiters, prefilledQuery: req.query.q || '', pageTitle: 'PreCheckd - Browse Verified Recruiters', metaDescription: 'Browse recruiters whose identity, phone, email and company have been checked, so you know who you are talking to before you share anything.', canonicalUrl: canon('/recruiter-search') });
  } catch (error) {
    console.error('Error loading recruiter search page:', error);
    res.render('recruiter-search', { recruiters: [], prefilledQuery: '', pageTitle: 'PreCheckd - Browse Verified Recruiters' });
  }
});

// Ask page: the live chat plus the question rows (text + optional video) from
// src/content/askAnswers.js. Indexable and listed in the sitemap.
router.get('/ask', (req, res) => {
  const answers = require('../content/askAnswers').getAnswers({ billingLive: process.env.BILLING_LIVE === 'true' });
  res.render('ask', { pageTitle: 'PreCheckd - Ask Us Anything', metaDescription: 'Plain answers about how PreCheckd works: verification, skill tests, pricing, who sees your information and how recruiters post and review.', canonicalUrl: canon('/ask'), answers });
});

router.get('/candidate-landing', (req, res) => {
  res.render('candidate-landing', { pageTitle: 'PreCheckd - For Job Seekers', metaDescription: 'Prove your skills with tests, get verified, and deal only with recruiters who are verified too. No more guessing who is real.', canonicalUrl: canon('/candidate-landing') });
});

// The free-year offer page: one headline, one offer, one button. It is the page to link from posts, comments, newsletters and
// ads (tag the link: precheckd.com/free-year?src=reddit-1 and the Link Sources page counts it). Spots left and the member
// counts are real; if the database cannot answer, those lines are simply left out.
router.get('/free-year', async (req, res) => {
  const plans = require('../services/billingPlans');
  let spotsLeft = null;
  try { spotsLeft = await require('../services/candidateBilling').foundingSpotsLeft(); }
  catch (e) { console.error('Could not count founding candidate spots for /free-year:', e.message); }
  let counts = [];
  try { counts = (await getTickerItems()).filter((i) => i.key === 'joined' || i.key === 'candidates'); }
  catch (e) { counts = []; }
  const offerOn = plans.candidateFreeYearOn() && (spotsLeft === null || spotsLeft > 0);
  res.render('free-year', {
    pageTitle: offerOn ? 'PreCheckd - Your first year free for tech professionals' : 'PreCheckd - Prove who you are and what you can do',
    metaDescription: offerOn
      ? 'Get your ID verified, earn skill levels from real tests and keep your applications organized. The first 1,000 tech professionals get their first year free, no card needed.'
      : 'Get your ID verified, earn skill levels from real tests and keep your applications organized, all in one place for tech professionals.',
    canonicalUrl: canon('/free-year'),
    offerOn, spotsLeft, size: plans.FOUNDING_CANDIDATES, counts, video: require('../content/freeYear').video,
    monthly: '$' + plans.PLANS.candidate_monthly.cents / 100, annual: '$' + plans.PLANS.candidate_annual.cents / 100,
  });
});

// The job application tracker page: the candidate-side applicant tracking system, as a page to link from posts and comments
// (tag it: precheckd.com/job-tracker?src=li-post-6). Same offer logic as /free-year; no counters, nothing invented.
router.get('/job-tracker', async (req, res) => {
  const plans = require('../services/billingPlans');
  let spotsLeft = null;
  try { spotsLeft = await require('../services/candidateBilling').foundingSpotsLeft(); }
  catch (e) { console.error('Could not count founding candidate spots for /job-tracker:', e.message); }
  const offerOn = plans.candidateFreeYearOn() && (spotsLeft === null || spotsLeft > 0);
  res.render('job-tracker', {
    pageTitle: 'PreCheckd - A job application tracker that updates itself',
    metaDescription: 'Track every job you apply for in one place. Use your own PreCheckd email on applications and your tracker updates itself from confirmations, interview requests and rejections.',
    canonicalUrl: canon('/job-tracker'),
    offerOn, size: plans.FOUNDING_CANDIDATES,
    monthly: '$' + plans.PLANS.candidate_monthly.cents / 100, annual: '$' + plans.PLANS.candidate_annual.cents / 100,
  });
});

router.get('/candidate-signup', async (req, res) => {
  try {
    const recruiterSlug = req.query.recruiter;
    let recruiter = null;

    if (recruiterSlug) {
      recruiter = await Recruiter.findOne({ slug: recruiterSlug, isActive: true, isSuspended: { $ne: true } });
    }

    if (req.session.candidateId) {
      const candidate = await Candidate.findById(req.session.candidateId);

      if (candidate && candidate.isPhoneVerified && candidate.isIdentityVerified) {
        if (recruiter) {
          req.session.candidateRecruiterSlug = recruiterSlug;
          return res.render('candidate-signup', {
            recruiter,
            alreadyVerified: true,
            pageTitle: 'PreCheckd - Get Verified'
          });
        }
        return res.redirect(`/candidate/${candidate.slug}`);
      }
    }

    // A logged-in, unverified candidate arriving from the profile/banner
    // jumps straight to the identity step instead of the email gate.
    let verifyIdentityOnly = false;
    let verifyCandidateSlug = null;
    if (req.query.verify === 'identity' && req.session.candidateId) {
      const loggedIn = await Candidate.findById(req.session.candidateId);
      if (loggedIn && !loggedIn.isIdentityVerified) {
        verifyIdentityOnly = true;
        verifyCandidateSlug = loggedIn.slug;
      }
    }

    res.render('candidate-signup', {
      recruiter: recruiter,
      alreadyVerified: false,
      verifyIdentityOnly,
      verifyCandidateSlug,
      pageTitle: 'PreCheckd - Get Verified',
      metaDescription: 'Create your candidate profile, verify your identity and show recruiters what you can really do.',
      canonicalUrl: canon('/candidate-signup'),
      robotsMeta: recruiterSlug || verifyIdentityOnly ? 'noindex' : ''
    });
  } catch (error) {
    console.error('Error loading candidate signup page:', error);
    res.render('candidate-signup', { recruiter: null, alreadyVerified: false, pageTitle: 'PreCheckd - Get Verified' });
  }
});

router.get('/login', (req, res) => {
  res.render('login', { pageTitle: 'PreCheckd - Members Login', robotsMeta: 'noindex' });
});

router.get('/terms', (req, res) => {
  res.render('terms', { pageTitle: 'PreCheckd - Terms of Service', metaDescription: 'The terms for using PreCheckd as a recruiter or candidate.', canonicalUrl: canon('/terms') });
});

router.get('/skills-explained', (req, res) => {
  res.render('skills-explained', { pageTitle: 'PreCheckd - How Skill Levels Work', metaDescription: 'How PreCheckd skill tests work: Foundational to Grandmaster levels instead of percentages, how retakes work, and what recruiters see.', canonicalUrl: canon('/skills-explained') });
});

router.get('/founder', (req, res) => {
  res.render('founder', { pageTitle: 'PreCheckd - From the Founder', metaDescription: 'Why Kent Mayer built PreCheckd after finding hiring broken: fake recruiters, ignored applications, and resumes nobody can check.', canonicalUrl: canon('/founder') });
});

// Resource center: the hub and the guides in src/content/resources.js.
const resources = require('../content/resources');
const withPath = (g) => ({ slug: g.slug, title: g.title, summary: g.summary, path: resources.pathFor(g) });

router.get('/resources', (req, res) => {
  res.render('resources', {
    pageTitle: 'Resource Center: Guides for Job Seekers | PreCheckd',
    metaDescription: 'Plain-language guides on fake recruiters, ghost jobs and how to tell whether a job offer is real, plus a free recruiter email checker.',
    canonicalUrl: canon('/resources'),
    guides: resources.GUIDES.map(withPath),
    extras: resources.EXTRAS,
  });
});

router.get('/resources/:slug', (req, res, next) => {
  const guide = resources.bySlug(req.params.slug);
  if (!guide) return next();
  const url = canon(resources.pathFor(guide));
  const ld = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: guide.title,
    description: guide.description,
    dateModified: guide.updated,
    mainEntityOfPage: url,
    author: { '@type': 'Organization', name: 'PreCheckd' },
    publisher: { '@type': 'Organization', name: 'PreCheckd' },
  }).replace(/</g, '\\u003c');
  res.render('resource-guide', {
    pageTitle: guide.title + ' | PreCheckd',
    metaDescription: guide.description,
    canonicalUrl: url,
    headExtra: '<script type="application/ld+json">' + ld + '</script>',
    guide,
    related: (guide.related || []).map(resources.bySlug).filter(Boolean).map(withPath),
  });
});

router.get('/privacy', (req, res) => {
  res.render('privacy', { pageTitle: 'PreCheckd - Privacy Policy', metaDescription: 'What PreCheckd collects, what it keeps, and the choices you have.', canonicalUrl: canon('/privacy') });
});

module.exports = router;