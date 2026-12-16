const express = require('express');
const router = express.Router();
const Candidate = require('../models/Candidate');
const crypto = require('crypto');
const multer = require('multer');
const mongoose = require('mongoose');
const FraudReport = require('../models/FraudReport');
const PendingFraudReport = require('../models/PendingFraudReport');
const Recruiter = require('../models/Recruiter');
const Message = require('../models/Message');
const { uploadFraudEvidence, validateEvidenceFile } = require('../utils/s3Upload');
const { createCoupon } = require('../utils/couponGenerator');
const {
  sendFraudReportThankYouEmail,
  sendFraudClaimInviteEmail,
  sendFraudReportNoticeEmail,
  sendFraudReportConfirmEmail,
  generateVerificationToken,
} = require('../services/emailService');
const { PUBLIC_EMAIL_DOMAINS } = require('../config/fraudConfig');

// At most one "you were named in a report" notice per account per day,
// so several same-day reports against the same person don't pile up into
// a string of emails that reads like harassment.
const NOTICE_DEBOUNCE_MS = 24 * 60 * 60 * 1000;

// Claim links are emailed, unprompted, to someone who may not check their
// inbox right away — longer-lived than the 30-minute forgot-password window.
const CLAIM_TOKEN_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

// IP-based rate limit for logged-out submissions — each one emails a real
// inbox (the confirmation link), so it's the one worth capping against
// someone hammering it with a string of made-up addresses. No real reporter should
// ever get near this; it's purely an anti-abuse backstop, not a throttle on
// legitimate traffic. In-memory is fine here — a single Render instance,
// and worst case on a restart is the limit resets early, not that it fails
// to limit anything.
const IP_RATE_LIMIT_MAX = 10;
const IP_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const ipRequestLog = new Map(); // ip -> array of request timestamps (ms)

function isOverIpRateLimit(ip) {
  const now = Date.now();
  const windowStart = now - IP_RATE_LIMIT_WINDOW_MS;

  const timestamps = (ipRequestLog.get(ip) || []).filter((t) => t > windowStart);

  if (timestamps.length >= IP_RATE_LIMIT_MAX) {
    ipRequestLog.set(ip, timestamps);
    return true;
  }

  timestamps.push(now);
  ipRequestLog.set(ip, timestamps);
  return false;
}

// Builds a unique slug from the reported email's local part. Claim accounts
// have no real name yet (the reporter only gives an email), so this is a
// placeholder — it's never shown publicly since isActive stays false until
// the account is verified.
async function makeClaimSlug(email) {
  const base = email.split('@')[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '') || 'recruiter';

  const existing = await Recruiter.findOne({ slug: base });
  if (!existing) {
    return base;
  }

  const suffix = crypto.randomBytes(3).toString('hex');
  return `${base}-${suffix}`;
}

// Creates the unverified "claim" account for a flagged email that doesn't
// match any existing recruiter, and emails them a one-time claim link.
// Never blocks the report itself — a failure here is logged, not thrown.
async function createClaimAccountAndInvite(normalizedReportedEmail) {
  try {
    const slug = await makeClaimSlug(normalizedReportedEmail);

    const claimAccount = new Recruiter({
      firstName: normalizedReportedEmail.split('@')[0],
      lastName: null,
      slug,
      email: normalizedReportedEmail,
      accountTier: 'unverified_claim',
      isActive: false,
    });

    const token = generateVerificationToken();
    claimAccount.loginToken = token;
    claimAccount.loginTokenExpires = Date.now() + CLAIM_TOKEN_TTL_MS;

    await claimAccount.save();

    sendFraudClaimInviteEmail(normalizedReportedEmail, token).catch((emailError) => {
      console.error('Failed to send fraud claim invite email:', emailError);
    });

    return claimAccount;
  } catch (error) {
    console.error('Failed to create claim account for flagged email:', error);
    return null;
  }
}

// Notifies an already-active account (standard, or a claim account that's
// since set a password — either way, `passwordHash` is the real signal
// that there's a dashboard for them to check) that a new report named them.
// Only called for an exact email match, never a domain match — a domain
// match points at a specific *different* person at the same company, and
// emailing the wrong named individual "you were reported" is exactly the
// kind of mistake this has to avoid.
//
// Two separate things happen here, on two separate schedules:
//   - An in-platform message, tied to this exact report via fraudReportId,
//     giving them somewhere to actually reply/dispute it. Created every
//     time — a quiet inbox item isn't the harassment risk a string of
//     emails would be, so this isn't debounced.
//   - The external email notice, still capped at once per 24 hours so
//     several same-day reports don't read as a pile-on.
async function maybeNotifyExistingAccount(recruiterId, reportId) {
  try {
    const account = await Recruiter.findById(recruiterId);
    if (!account || !account.passwordHash) {
      return false; // no usable dashboard to send them to yet
    }

    Message.create({
      senderType: 'system',
      recipientType: 'recruiter',
      recipientId: account._id,
      fraudReportId: reportId,
      subject: 'A report was filed about your account',
      body: 'A candidate submitted feedback on PreCheckd mentioning your account. This hasn\'t been reviewed or verified by PreCheckd — we\'re letting you know right away, for transparency, so you have the chance to respond. Reply here if you\'d like to share your side or dispute it.',
    }).catch((messageError) => {
      console.error('Failed to create fraud dispute thread message:', messageError);
    });

    const recentlyNotified = account.lastFraudNotifiedAt
      && (Date.now() - account.lastFraudNotifiedAt.getTime()) < NOTICE_DEBOUNCE_MS;
    if (recentlyNotified) {
      return true; // debounced on the email only — the account was still contacted via the in-platform message above
    }

    account.lastFraudNotifiedAt = new Date();
    await account.save();

    sendFraudReportNoticeEmail(account.email).catch((emailError) => {
      console.error('Failed to send fraud report notice email:', emailError);
    });

    return true;
  } catch (error) {
    console.error('Failed to check/send fraud report notice:', error);
    return false;
  }
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

const MAX_REPORTS_PER_EMAIL_PER_DAY = 5;
// Unconfirmed reports per address per day: enough for a missed email and a retry, not enough to fill a stranger's inbox.
const MAX_PENDING_PER_EMAIL_PER_DAY = 3;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const THANKYOU_DISCOUNT_TYPE = 'percentage';
const THANKYOU_DISCOUNT_VALUE = 20;
const THANKYOU_EXPIRES_IN_DAYS = 90;

// A logged-in candidate with a verified account email is already proven; their report skips the confirmation email
// and always uses the account's own address (a typed one is ignored).
async function trustedCandidateFor(req) {
  if (!req.session || !req.session.candidateId) return null;
  const candidate = await Candidate.findById(req.session.candidateId);
  return candidate && candidate.emailVerifiedAt ? candidate : null;
}

// Everything that happens once a report is real: match it to an account (or create the unverified claim account),
// notify, save, and send the thank-you with the coupon. Used for a trusted candidate right away and for everyone
// else when they click the link in the confirmation email.
async function finalizeReport({ id, reporterEmail, reporterCandidateId, reportedEmail, reasonCategory, description, evidenceScreenshotUrl, ipAddress }) {
  const normalizedReporterEmail = String(reporterEmail).trim().toLowerCase();
  const normalizedReportedEmail = String(reportedEmail).trim().toLowerCase();
  const reportedDomain = normalizedReportedEmail.split('@')[1] || '';

  let matchedRecruiterId = null;
  let matchType = null;

  const exactMatch = await Recruiter.findOne({ email: normalizedReportedEmail });
  if (exactMatch) {
    matchedRecruiterId = exactMatch._id;
    matchType = 'email';
  } else if (reportedDomain && !PUBLIC_EMAIL_DOMAINS.includes(reportedDomain)) {
    const escapedDomain = reportedDomain.replace(/\./g, '\\.');
    const domainMatch = await Recruiter.findOne({ email: new RegExp(`@${escapedDomain}$`, 'i') });
    if (domainMatch) {
      matchedRecruiterId = domainMatch._id;
      matchType = 'domain';
    }
  }

  // No existing recruiter at all (by email or domain) — create the
  // unverified claim account and invite them to see what was reported.
  // A later report against the same email will find this account via
  // the exact-email match above, so this only ever fires once per email.
  // Skipped for personal email providers (gmail.com, etc.) — there's no
  // company identity to tie the account to, and it's far more likely to
  // be a wrong-number-style mistaken report than a real recruiter.
  if (!matchedRecruiterId && !PUBLIC_EMAIL_DOMAINS.includes(reportedDomain)) {
    const claimAccount = await createClaimAccountAndInvite(normalizedReportedEmail);
    if (claimAccount) {
      matchedRecruiterId = claimAccount._id;
      matchType = 'email';
    }
  }

  const report = new FraudReport({
    _id: id,
    reporterEmail: normalizedReporterEmail,
    reporterCandidateId: reporterCandidateId || null,
    reportedEmail: normalizedReportedEmail,
    reportedDomain,
    reasonCategory,
    description: description || '',
    evidenceScreenshotUrl: evidenceScreenshotUrl || undefined,
    matchedRecruiterId,
    matchType,
    ipAddress,
  });

  // Exact match to an account that already existed before this report
  // (not the claim-creation branch above, so it's either a standard
  // recruiter or a previously claimed account — a brand-new claim
  // account has no passwordHash yet, so this is a no-op for it anyway,
  // since it already got its own invite email moments ago).
  if (matchType === 'email' && exactMatch) {
    report.recruiterNotified = await maybeNotifyExistingAccount(matchedRecruiterId, report._id);
  }

  await report.save();

  let couponCode = null;
  try {
    const coupon = await createCoupon({
      issuedToEmail: normalizedReporterEmail,
      source: 'fraud-report-thankyou',
      sourceId: report._id,
      discountType: THANKYOU_DISCOUNT_TYPE,
      discountValue: THANKYOU_DISCOUNT_VALUE,
      expiresInDays: THANKYOU_EXPIRES_IN_DAYS,
    });
    couponCode = coupon.code;
  } catch (couponError) {
    console.error('Could not generate thank-you coupon:', couponError);
  }

  try {
    await sendFraudReportThankYouEmail(normalizedReporterEmail, couponCode);
  } catch (emailError) {
    // A failed email send should never block the report itself — the
    // on-page thank-you screen still shows the coupon either way.
    console.error('Could not send fraud report thank-you email:', emailError);
  }

  return { report, couponCode };
}

router.get('/', async (req, res) => {
  // "Report this sender" from the checker pre-fills the reported address (only if it looks like an email).
  const asked = typeof req.query.reported === 'string' ? req.query.reported.trim().toLowerCase() : '';
  const formValues = asked.length <= 254 && EMAIL_REGEX.test(asked) ? { reportedEmail: asked } : {};
  let trusted = null;
  try { trusted = await trustedCandidateFor(req); } catch (e) { trusted = null; }
  res.render('fraud', { error: null, success: false, couponCode: null, step: 'form', formValues, trustedEmail: trusted ? trusted.email : null });
});

router.post('/report', upload.single('evidenceScreenshot'), async (req, res) => {
  const { reporterEmail: typedReporterEmail, reportedEmail, reasonCategory, description } = req.body;

  // Carries whatever they'd already typed back into the view on any error.
  const formValues = { reporterEmail: typedReporterEmail, reportedEmail, reasonCategory, description };

  // Filed from a logged-in candidate's Safety Center: the result goes back there.
  const fromSafety = req.body.fromSafety === '1' && Boolean(req.session.candidateId);
  let trustedCandidate = null;

  function renderError(message) {
    if (fromSafety) {
      req.session.safetyFlash = { error: message, form: { reportedEmail, reasonCategory, description } };
      return res.redirect('/safety?tab=report');
    }
    return res.render('fraud', { error: message, success: false, couponCode: null, step: 'form', formValues, trustedEmail: trustedCandidate ? trustedCandidate.email : null });
  }

  try {
    trustedCandidate = await trustedCandidateFor(req);
    if (fromSafety && !trustedCandidate) {
      return renderError('Verify your account email before filing a report.');
    }

    const reporterEmail = trustedCandidate ? trustedCandidate.email : typedReporterEmail;

    if (!reporterEmail || !EMAIL_REGEX.test(String(reporterEmail).trim())) {
      return renderError('Please provide a valid email address for yourself.');
    }
    if (!reportedEmail || !EMAIL_REGEX.test(reportedEmail.trim())) {
      return renderError('Please provide a valid email address for the recruiter you are reporting.');
    }
    if (!reasonCategory) {
      return renderError('Please select a reason.');
    }

    const normalizedReporterEmail = String(reporterEmail).trim().toLowerCase();
    const cleanDescription = typeof description === 'string' ? description.trim() : '';

    if (req.file) {
      const validation = validateEvidenceFile(req.file);
      if (!validation.valid) {
        return renderError(validation.error);
      }
    }

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recentCount = await FraudReport.countDocuments({
      reporterEmail: normalizedReporterEmail,
      createdAt: { $gte: since },
    });
    if (recentCount >= MAX_REPORTS_PER_EMAIL_PER_DAY) {
      return renderError('You have submitted the maximum number of reports for today. Please try again tomorrow.');
    }

    // A logged-in candidate could otherwise dodge the cap above by just
    // using a different email each time — this closes that off by also
    // capping per-account. Doesn't apply to a logged-out submission;
    // there's no account to tie it to.
    if (req.session.candidateId) {
      const recentAccountCount = await FraudReport.countDocuments({
        reporterCandidateId: req.session.candidateId,
        createdAt: { $gte: since },
      });
      if (recentAccountCount >= MAX_REPORTS_PER_EMAIL_PER_DAY) {
        return renderError('You have submitted the maximum number of reports for today. Please try again tomorrow.');
      }
    }

    const id = new mongoose.Types.ObjectId();

    // Trusted candidate: the account email is already verified, so the report is filed right away.
    if (trustedCandidate) {
      const evidenceScreenshotUrl = req.file ? await uploadFraudEvidence(id, req.file) : undefined;
      const { couponCode } = await finalizeReport({
        id,
        reporterEmail: normalizedReporterEmail,
        reporterCandidateId: req.session.candidateId,
        reportedEmail,
        reasonCategory,
        description: cleanDescription,
        evidenceScreenshotUrl,
        ipAddress: req.ip,
      });
      if (fromSafety) {
        req.session.safetyFiled = { couponCode };
        return res.redirect('/safety?tab=reports&filed=1');
      }
      return res.render('fraud', { error: null, success: true, couponCode, step: 'form', formValues: {}, trustedEmail: trustedCandidate.email });
    }

    // Everyone else: hold the report and email a confirmation link. Each submission emails a real inbox, so cap it
    // per network and per address before sending anything.
    if (isOverIpRateLimit(req.ip)) {
      return renderError('Too many requests from this network. Please try again later.');
    }
    const pendingCount = await PendingFraudReport.countDocuments({ reporterEmail: normalizedReporterEmail, createdAt: { $gte: since } });
    if (pendingCount >= MAX_PENDING_PER_EMAIL_PER_DAY) {
      return renderError('We already sent confirmation emails to this address today. Please check your inbox (and spam) for the link.');
    }

    const evidenceScreenshotUrl = req.file ? await uploadFraudEvidence(id, req.file) : undefined;
    const token = crypto.randomBytes(24).toString('hex');
    const pending = await PendingFraudReport.create({
      _id: id,
      token,
      reporterEmail: normalizedReporterEmail,
      reportedEmail: reportedEmail.trim().toLowerCase(),
      reasonCategory,
      description: cleanDescription,
      evidenceScreenshotUrl,
      ipAddress: req.ip,
    });

    try {
      await sendFraudReportConfirmEmail(normalizedReporterEmail, `${process.env.APP_BASE_URL}/fraud/confirm/${token}`);
    } catch (emailError) {
      console.error('Could not send fraud report confirmation email:', emailError);
      await PendingFraudReport.deleteOne({ _id: pending._id }).catch(() => {});
      return renderError("We couldn't send the confirmation email. Please check the address and try again.");
    }

    return res.render('fraud', { error: null, success: false, couponCode: null, step: 'sent', formValues: { reporterEmail: normalizedReporterEmail }, trustedEmail: null });
  } catch (error) {
    console.error('Error submitting fraud report:', error);
    return renderError('Something went wrong submitting your report. Please try again.');
  }
});

// The link in the confirmation email. The report only becomes real here.
router.get('/confirm/:token', async (req, res) => {
  const expired = () => res.render('fraud', {
    error: 'This confirmation link has expired or is not valid. You can file the report again below.',
    success: false, couponCode: null, step: 'form', formValues: {}, trustedEmail: null,
  });
  try {
    const token = String(req.params.token || '');
    if (!/^[a-f0-9]{48}$/.test(token)) return expired();

    // Claim it first so a double click (or an email scanner opening the link too) files the report only once.
    const claimed = await PendingFraudReport.findOneAndUpdate({ token, confirmedAt: null }, { $set: { confirmedAt: new Date() } });
    if (!claimed) {
      const done = await PendingFraudReport.findOne({ token });
      if (!done) return expired();
      return res.render('fraud', { error: null, success: true, alreadyConfirmed: true, couponCode: null, step: 'form', formValues: {}, trustedEmail: null });
    }

    try {
      const { couponCode } = await finalizeReport({
        id: claimed._id,
        reporterEmail: claimed.reporterEmail,
        reporterCandidateId: null,
        reportedEmail: claimed.reportedEmail,
        reasonCategory: claimed.reasonCategory,
        description: claimed.description,
        evidenceScreenshotUrl: claimed.evidenceScreenshotUrl,
        ipAddress: claimed.ipAddress,
      });
      return res.render('fraud', { error: null, success: true, couponCode, step: 'form', formValues: {}, trustedEmail: null });
    } catch (error) {
      console.error('Error filing confirmed fraud report:', error);
      await PendingFraudReport.updateOne({ _id: claimed._id }, { $set: { confirmedAt: null } }).catch(() => {});
      return res.render('fraud', { error: 'Something went wrong filing your report. Please click the link in your email again.', success: false, couponCode: null, step: 'form', formValues: {}, trustedEmail: null });
    }
  } catch (error) {
    console.error('Error confirming fraud report:', error);
    return expired();
  }
});

module.exports = router;
