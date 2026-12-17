// The free recruiter "viewer" tier: a recruiter a candidate invited. Rules and wording live in services/profileInvites.js and
// services/viewerTier.js; the walls around it are in middleware/viewerGate.js.
//
//   /viewer/i/:token        the link in the invitation email (public): join, or log in and add the candidate
//   /viewer                 their list of candidates, an "add with a code" box, and what upgrading unlocks
//   /viewer/candidate/:id   one candidate's profile (the normal profile page without the parts that need approval or a plan)
//   /viewer/upgrade         the "verify and pay" page every locked thing points to
const express = require('express');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const router = express.Router();
const Recruiter = require('../models/Recruiter');
const Candidate = require('../models/Candidate');
const ConnectionRequest = require('../models/ConnectionRequest');
const Message = require('../models/Message');
const invites = require('../services/profileInvites');
const viewerTier = require('../services/viewerTier');
const membership = require('../services/membership');
const skillsService = require('../services/skills');
const { isBlockedEmailDomain } = require('../utils/blockedEmailDomains');
const { checkDomainAge } = require('../utils/domainAgeCheck');
const { getFullCandidateView } = require('../utils/candidateAnonymization');
const { sharedContactFor } = require('../utils/contactSharing');
const { buildPane } = require('../utils/conversation');
const { recordView } = require('../utils/viewTracker');

router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const OBJECT_ID = /^[a-f0-9]{24}$/i;
const joinHelpers = () => require('./founding-recruiter').helpers;

// ---- the emailed link (no login) ----

async function renderInvite(res, state, extra = {}) {
  const { invite = null, error = '', form = {}, candidate = null } = extra;
  let name = 'a PreCheckd member';
  let c = candidate;
  if (!c && invite) c = await Candidate.findById(invite.candidateId).select('firstName lastName');
  if (c) name = `${c.firstName || ''} ${c.lastName || ''}`.trim() || name;
  return res.render('viewer-join', {
    pageTitle: 'See a verified profile | PreCheckd', robotsMeta: 'noindex', state, invite, candidateName: name,
    token: extra.token || '', error, form, code: extra.code || ''
  });
}

router.get('/i/:token', async (req, res) => {
  try {
    const token = req.params.token;
    const found = await invites.lookup(token);
    if (found.state === 'invalid') return renderInvite(res.status(404), 'invalid', { token });
    if (found.state === 'stopped' || found.state === 'closed') return renderInvite(res, found.state, { token, invite: found.invite });

    const invite = found.invite;
    const account = await Recruiter.findOne({ email: invite.toEmail });
    if (account) {
      // They already have an account: logged in as that account, the candidate is added on the spot.
      if (req.session.recruiterId && String(req.session.recruiterId) === String(account._id)) {
        const result = await invites.joinWithToken(account, token);
        if (result.error) return renderInvite(res.status(400), 'login', { token, invite, error: result.error });
        return res.redirect(`/viewer?done=${result.already ? 'already' : 'added'}`);
      }
      const candidate = await Candidate.findById(invite.candidateId).select('inviteCode firstName lastName');
      return renderInvite(res, 'login', { token, invite, candidate, code: invites.prettyCode(candidate && candidate.inviteCode) });
    }
    if (found.state === 'joined') return renderInvite(res, 'closed', { token, invite });
    return renderInvite(res, 'join', { token, invite, form: { company: '' } });
  } catch (error) {
    console.error('Error loading invitation:', error);
    res.status(500).send('Server error');
  }
});

// Step 1: make the free account and text a code. The email address is the one the invitation was sent to, and opening the
// link is what confirms it.
router.post('/i/:token/join', async (req, res) => {
  try {
    const found = await invites.lookup(req.params.token);
    if (found.state !== 'open') return res.status(400).json({ error: 'This invitation is no longer open.' });
    const invite = found.invite;
    const b = req.body || {};
    const firstName = String(b.firstName || '').trim().slice(0, 60);
    const lastName = String(b.lastName || '').trim().slice(0, 60);
    const company = String(b.company || '').trim().slice(0, 120);
    const password = String(b.password || '');
    const email = invite.toEmail;

    if (b.acceptTerms !== 'yes' && b.acceptTerms !== true) return res.status(400).json({ error: 'Please agree to the Terms of Service and Privacy Policy to continue.' });
    if (!firstName || !lastName || !b.phone) return res.status(400).json({ error: 'Please fill in your name and phone number.' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    if (isBlockedEmailDomain(email)) return res.status(400).json({ error: 'This invitation was sent to a personal email address. Please ask the candidate to send it to your company email.' });

    const h = joinHelpers();
    const phone = h.normalizePhoneToE164(String(b.phone));
    if (!phone) return res.status(400).json({ error: 'PreCheckd currently only supports recruiters with a US phone number.' });

    const before = await require('../services/accountDeletion').previous({ email, phone });
    if (before && before.blocked) return res.status(400).json({ error: 'We cannot create an account with these details.' });
    if (await Recruiter.findOne({ email })) return res.status(400).json({ error: 'There is already an account for this email. Log in, then open the link in your invitation again.' });
    if (await Candidate.findOne({ email })) return res.status(400).json({ error: 'We cannot create an account with these details.' });
    if (await Recruiter.findOne({ phone })) return res.status(400).json({ error: 'This phone number is already associated with a recruiter account.' });

    let domainVerifiedAt = null;
    let domainRegisteredYear = null;
    try {
      const check = await checkDomainAge(email.split('@')[1]);
      if (check && check.verified) { domainVerifiedAt = new Date(); domainRegisteredYear = check.registeredYear; }
    } catch (e) { /* the domain check is a bonus signal; never block a signup on it */ }

    const recruiter = await Recruiter.create({
      firstName, lastName, slug: await h.makeSlug(firstName, lastName), email, phone,
      passwordHash: await bcrypt.hash(password, 10), company: company || 'Not provided',
      accountTier: 'viewer', isActive: false, isPhoneVerified: false, isIdentityVerified: false,
      termsAcceptedAt: new Date(), emailVerifiedAt: new Date(), domainVerifiedAt, domainRegisteredYear,
      source: (req.session && req.session.src) || 'viewer-invite'
    });

    const code = h.generateSixDigitCode();
    try {
      await h.sendVerificationCode(phone, code);
    } catch (smsError) {
      console.error('Failed to send SMS for viewer signup:', smsError);
      await Recruiter.deleteOne({ _id: recruiter._id });
      return res.status(500).json({ error: 'Failed to send the verification code. Please check your phone number and try again.' });
    }
    require('../services/signupAlert').notifyNewSignup('recruiter', recruiter);
    delete req.session.candidateId;
    req.session.recruiterId = recruiter._id.toString();
    req.session.phone = phone;
    req.session.phoneVerificationCode = code;
    req.session.phoneVerificationExpires = Date.now() + 10 * 60 * 1000;

    res.json({
      success: true,
      message: h.MOCK_SMS ? `[TEST MODE] Verification code sent to ${phone} (use 123456)` : `Verification code sent to ${phone}`
    });
  } catch (error) {
    console.error('Error creating viewer account:', error);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// Step 2 (after the phone code is checked by /api/founding-recruiter/verify-phone): give them the candidate.
router.post('/i/:token/finish', async (req, res) => {
  try {
    if (!req.session.recruiterId) return res.status(403).json({ error: 'Please start again from the link in your email.' });
    const recruiter = await Recruiter.findById(req.session.recruiterId);
    if (!recruiter) return res.status(403).json({ error: 'Please start again from the link in your email.' });
    if (!recruiter.isPhoneVerified) return res.status(400).json({ error: 'Please confirm your phone number first.' });
    const result = await invites.joinWithToken(recruiter, req.params.token);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json({ success: true, redirect: '/viewer?done=welcome' });
  } catch (error) {
    console.error('Error finishing viewer signup:', error);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// Stopping needs a button press, so a mail scanner opening the link cannot do it by accident.
router.get('/i/:token/stop', async (req, res) => {
  try {
    const found = await invites.lookup(req.params.token);
    if (found.state === 'invalid') return renderInvite(res.status(404), 'invalid', { token: req.params.token });
    return renderInvite(res, 'stop_ask', { token: req.params.token, invite: found.invite });
  } catch (error) {
    console.error('Error loading stop page:', error);
    res.status(500).send('Server error');
  }
});

router.post('/i/:token/stop', async (req, res) => {
  try {
    const inv = await invites.stop(req.params.token);
    if (!inv) return renderInvite(res.status(404), 'invalid', { token: req.params.token });
    return renderInvite(res, 'stopped_done', { token: req.params.token });
  } catch (error) {
    console.error('Error stopping invitations:', error);
    res.status(500).send('Server error');
  }
});

// ---- signed-in recruiters ----

async function requireRecruiter(req, res, next) {
  try {
    if (!req.session.recruiterId) return res.redirect('/login');
    const recruiter = await Recruiter.findById(req.session.recruiterId);
    if (!recruiter) return res.redirect('/login');
    req.recruiter = recruiter;
    next();
  } catch (error) {
    next(error);
  }
}

const NOTICES = {
  welcome: 'You are in. Here is the profile you were invited to see.',
  added: 'Added. You can see their profile and message them.',
  already: 'That candidate is already on your list.'
};

router.get('/', requireRecruiter, async (req, res) => {
  try {
    const recruiter = req.recruiter;
    const limited = viewerTier.isLimited(recruiter);
    const rows = recruiter.isPhoneVerified
      ? await ConnectionRequest.find({ recruiterId: recruiter._id, status: 'accepted' }).sort({ respondedAt: -1, createdAt: -1 }).populate('candidateId')
      : [];
    const ids = rows.map((r) => r._id);
    const unreadRows = ids.length
      ? await Message.aggregate([
        { $match: { recipientType: 'recruiter', recipientId: recruiter._id, readAt: null, connectionRequestId: { $in: ids } } },
        { $group: { _id: '$connectionRequestId', n: { $sum: 1 } } }
      ])
      : [];
    const unread = new Map(unreadRows.map((u) => [String(u._id), u.n]));
    const people = rows.filter((r) => r.candidateId).map((r) => {
      const c = r.candidateId;
      const view = getFullCandidateView(c, sharedContactFor(r, 'recruiter', c));
      return {
        id: String(r._id), name: view.displayName, photoUrl: view.photoUrl, verification: view.verification,
        initials: `${(c.firstName || '?').charAt(0)}${(c.lastName || '').charAt(0)}`.toUpperCase(),
        titles: (c.workHistory || []).slice(0, 1).map((w) => w.jobTitle).filter(Boolean),
        unavailable: membership.isLapsed(c), unread: unread.get(String(r._id)) || 0,
        sinceInvite: r.viaInvite
      };
    });
    res.render('viewer-home', {
      pageTitle: 'Your candidates | PreCheckd', robotsMeta: 'noindex', recruiter, limited, people,
      phoneVerified: Boolean(recruiter.isPhoneVerified), phoneTail: String(recruiter.phone || '').slice(-4),
      notice: NOTICES[req.query.done] || '', error: req.query.error ? String(req.query.error).slice(0, 200) : ''
    });
  } catch (error) {
    console.error('Error loading viewer home:', error);
    res.status(500).send('Server error');
  }
});

router.post('/add', requireRecruiter, async (req, res) => {
  try {
    const result = await invites.addByCode(req.recruiter, (req.body || {}).code);
    if (result.error) return res.redirect(`/viewer?error=${encodeURIComponent(result.error)}`);
    res.redirect(`/viewer?done=${result.already ? 'already' : 'added'}`);
  } catch (error) {
    console.error('Error adding a candidate by code:', error);
    res.status(500).send('Server error');
  }
});

// One candidate: the normal profile page, minus video, interview answers, resume and test requests (all of which need the
// candidate's approval or a paid plan), with the conversation beside it.
router.get('/candidate/:id', requireRecruiter, async (req, res) => {
  try {
    if (!OBJECT_ID.test(req.params.id)) return res.status(404).send('Not found.');
    const recruiter = req.recruiter;
    // Someone who has paid uses the full page.
    if (!viewerTier.isLimited(recruiter)) {
      const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
      return res.redirect(`/recruiter-dashboard/requests/${req.params.id}/candidate${qs}`);
    }
    const request = await ConnectionRequest.findById(req.params.id).populate('candidateId');
    if (!request || String(request.recruiterId) !== String(recruiter._id)) return res.status(403).send('Not authorized.');
    if (request.status !== 'accepted') return res.status(403).send('This candidate is not on your list.');
    const candidate = request.candidateId;
    if (!candidate) return res.status(404).send('Not found.');
    if (membership.isLapsed(candidate)) return res.render('not-member', { pageTitle: 'Not a member | PreCheckd', backHref: '/viewer' });

    const pane = await buildPane({ type: 'recruiter', id: String(recruiter._id) }, String(request._id));
    await recordView(req, 'candidate', candidate._id);

    res.render('recruiter-candidate-profile', {
      viewerMode: true,
      testPanel: null,
      pane,
      requestId: request._id,
      fullAccessStatus: 'none',
      references: await require('../services/references').approvedFor(candidate._id),
      skillsView: await skillsService.recruiterView(candidate, { recruiterId: String(recruiter._id) }),
      candidate: getFullCandidateView(candidate, sharedContactFor(request, 'recruiter', candidate)),
      video: null,
      resumeUrl: null,
      title: `${candidate.firstName} ${candidate.lastName} | PreCheckd`
    });
  } catch (error) {
    console.error('Error loading viewer candidate profile:', error);
    res.status(500).send('Server error');
  }
});

router.get('/upgrade', requireRecruiter, (req, res) => {
  res.render('viewer-upgrade', {
    pageTitle: 'Verify and upgrade | PreCheckd', robotsMeta: 'noindex', recruiter: req.recruiter,
    limited: viewerTier.isLimited(req.recruiter), from: String(req.query.from || '').slice(0, 20)
  });
});

module.exports = router;
