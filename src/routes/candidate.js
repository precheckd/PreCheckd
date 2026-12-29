const { properName } = require('../utils/properName');
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const { PinpointSMSVoiceV2Client, SendNotifyTextMessageCommand } = require('@aws-sdk/client-pinpoint-sms-voice-v2');
const Candidate = require('../models/Candidate');
const Recruiter = require('../models/Recruiter');
const { notify } = require('../services/notifications');
const ConnectionRequest = require('../models/ConnectionRequest');
const { ensureMailAlias } = require('../utils/mailAlias');
const {
  sendCandidateVerificationLink,
  generateVerificationToken,
  generateSixDigitCode
} = require('../services/emailService');
const { uploadResume } = require('../utils/s3Upload');
const { parseResume } = require('../utils/resumeParser');
const { syncWithCredly } = require('../utils/credlyVerification');

const MOCK_SMS = process.env.MOCK_SMS === 'true';
const MOCK_IDENTITY = process.env.MOCK_IDENTITY === 'true';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

const smsClient = new PinpointSMSVoiceV2Client({
  region: process.env.AWS_SMS_REGION,
  credentials: {
    accessKeyId: process.env.AWS_SMS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SMS_SECRET_ACCESS_KEY,
  },
});

const NOTIFY_CONFIGURATION_ID = process.env.AWS_NOTIFY_CONFIGURATION_ID;
const NOTIFY_TEMPLATE_ID = process.env.AWS_NOTIFY_TEMPLATE_ID;

async function makeSlug(firstName, lastName) {
  const base = `${firstName}-${lastName}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');

  const existing = await Candidate.findOne({ slug: base });
  if (!existing) {
    return base;
  }

  const suffix = crypto.randomBytes(3).toString('hex');
  return `${base}-${suffix}`;
}

function normalizePhoneToE164(rawPhone) {
  const digitsOnly = rawPhone.replace(/\D/g, '');

  if (digitsOnly.length === 10) {
    return `+1${digitsOnly}`;
  }
  if (digitsOnly.length === 11 && digitsOnly.startsWith('1')) {
    return `+${digitsOnly}`;
  }
  if (rawPhone.trim().startsWith('+')) {
    return rawPhone.trim();
  }
  return null;
}

async function sendVerificationCode(phone, code) {
  if (MOCK_SMS) {
    console.log(`[MOCK SMS] Would send code ${code} to ${phone}`);
    return { mock: true };
  }

  const result = await smsClient.send(new SendNotifyTextMessageCommand({
    NotifyConfigurationId: NOTIFY_CONFIGURATION_ID,
    DestinationPhoneNumber: phone,
    TemplateId: NOTIFY_TEMPLATE_ID,
    TemplateVariables: { code },
  }));
  // What AWS said, so a code that never arrives can be traced (the phone number is shortened in the log).
  console.log(`SMS handed to AWS for ***${String(phone).slice(-4)}: messageId=${result && result.MessageId}, region=${process.env.AWS_SMS_REGION}, config=${NOTIFY_CONFIGURATION_ID ? 'set' : 'MISSING'}, template=${NOTIFY_TEMPLATE_ID ? 'set' : 'MISSING'}`);
  return result;
}

async function processResumeInBackground(candidateId, file) {
  try {
    const candidate = await Candidate.findById(candidateId);
    if (!candidate) return;

    const resumeUrl = await uploadResume(candidateId, file);
    candidate.resumeUrl = resumeUrl;
    await candidate.save();

    const parsed = await parseResume(file);

    candidate.bio = parsed.bio;
    candidate.workHistory = parsed.workHistory;
    candidate.educationHistory = parsed.educationHistory;
    candidate.certifications = parsed.certifications;
    candidate.resumeParsingStatus = 'complete';

    // There's no Credly-username field on the signup form, so this is an
    // auto-guess-only attempt (firstname-lastname against Credly's public
    // directory) — same as what the edit page falls back to when the
    // candidate hasn't set a username yet. Never throws: a failed guess
    // just means no certs get auto-verified yet, not a signup error.
    await syncWithCredly(candidate, null);

    await candidate.save();
  } catch (error) {
    console.error('Resume parsing failed:', error);
    try {
      await Candidate.findByIdAndUpdate(candidateId, { resumeParsingStatus: 'failed' });
    } catch (updateError) {
      console.error('Failed to mark resume parsing as failed:', updateError);
    }
  }
}

// Log out — candidates get sent back to their own entry point, not the
// recruiter login page.
router.get('/logout', (req, res) => {
  req.session.destroy(() => {
    res.redirect('/candidate-signup');
  });
});

// Checks whether a typed email belongs to an existing candidate, so the
// signup page can branch to the password-login step instead of full signup.
router.post('/check-email', async (req, res) => {
  try {
    const { email, recruiterSlug } = req.body;

    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    const normalizedEmail = email.trim().toLowerCase();

    // Every email is tied to one account sitewide — a recruiter email has
    // no candidate record to find here, so without this check it would
    // silently fall through to "start a new candidate signup" instead of
    // telling them to use the one login.
    const existingRecruiter = await Recruiter.findOne({ email: normalizedEmail });
    if (existingRecruiter) {
      return res.status(400).json({ error: 'This email is registered as a recruiter account. Please use the Log In button instead.' });
    }

    if (recruiterSlug) {
      req.session.candidateRecruiterSlug = recruiterSlug;
    }

    const candidate = await Candidate.findOne({ email: normalizedEmail });

    if (!candidate) {
      return res.json({ exists: false });
    }

    req.session.candidatePendingLoginId = candidate._id.toString();

    res.json({ exists: true, firstName: candidate.firstName, hasPassword: Boolean(candidate.passwordHash) });
  } catch (error) {
    console.error('Error checking candidate email:', error);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// Returning candidate: password login (replaces the old emailed 6-digit code)
router.post('/login', async (req, res) => {
  try {
    const { password } = req.body;
    const candidateId = req.session.candidatePendingLoginId;

    if (!candidateId) {
      return res.status(400).json({ error: 'No login attempt in progress. Please start over.' });
    }

    const candidate = await Candidate.findById(candidateId);

    if (!candidate) {
      return res.status(400).json({ error: 'No login attempt in progress. Please start over.' });
    }

    if (!candidate.passwordHash) {
      return res.status(400).json({
        error: 'This account hasn\'t set a password yet. Use "Forgot password?" below to set one.'
      });
    }

    if (!password) {
      return res.status(400).json({ error: 'Password is required' });
    }

    const matches = await bcrypt.compare(password, candidate.passwordHash);
    if (!matches) {
      return res.status(400).json({ error: 'Incorrect password. Please try again.' });
    }

    // Clear any stale recruiter session from earlier in this browser —
    // otherwise res.locals in app.js sets both loggedIn*Slug and both
    // account types' sidebar tools render at once.
    delete req.session.recruiterId;
    req.session.candidateId = candidate._id.toString();
    delete req.session.candidatePendingLoginId;

    res.json({
      success: true,
      recruiterSlug: req.session.candidateRecruiterSlug || null,
      isFullyVerified: Boolean(candidate.isPhoneVerified && candidate.isIdentityVerified),
      slug: candidate.slug
    });
  } catch (error) {
    console.error('Error logging in candidate:', error);
    res.status(500).json({ error: 'Failed to log in' });
  }
});

// Step 1: New candidate signup — details + optional resume upload
router.post('/signup', upload.single('resume'), async (req, res) => {
  try {
    const { firstName, lastName, email, phone, password, acceptTerms } = req.body;
    const release = require('../services/releaseAuthorization').record({ accepted: req.body.acceptRelease, typedName: req.body.releaseName, firstName, lastName, ip: req.ip });

    if (acceptTerms !== 'yes' && acceptTerms !== true) {
      return res.status(400).json({ error: 'Please agree to the Terms of Service and Privacy Policy to continue.' });
    }

    if (!firstName || !lastName || !email || !phone || !password) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    if (release.error) return res.status(400).json({ error: release.error });
    const linkedin = require('../utils/linkedin').fromBody(req.body);
    if (linkedin.error) return res.status(400).json({ error: linkedin.error });

    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    }

    const normalizedPhone = normalizePhoneToE164(phone);
    if (!normalizedPhone) {
      return res.status(400).json({ error: 'Please enter a valid phone number.' });
    }

    const before = await require('../services/accountDeletion').previous({ email, phone: normalizedPhone });
    if (before && before.blocked) return res.status(400).json({ error: 'We cannot create an account with these details.' });

    const existingEmail = await Candidate.findOne({ email });
    if (existingEmail) {
      return res.status(400).json({ error: 'Email already registered' });
    }

    // Sitewide rule: one email, one account. The /check-email step above
    // already screens this for the normal signup path, but this route is
    // reachable directly, so it needs its own check rather than trusting
    // that gate was used.
    const existingRecruiterEmail = await Recruiter.findOne({ email });
    if (existingRecruiterEmail) {
      return res.status(400).json({ error: 'This email is registered as a recruiter account. Please use the Log In button instead.' });
    }

    const existingPhone = await Candidate.findOne({ phone: normalizedPhone });
    if (existingPhone) {
      return res.status(400).json({ error: 'This phone number is already associated with a candidate account.' });
    }

    const slug = await makeSlug(firstName, lastName);
    const emailToken = generateVerificationToken();

    const passwordHash = await bcrypt.hash(password, 10);

    const candidate = new Candidate({
      firstName,
      lastName,
      slug,
      email,
      phone: normalizedPhone,
      passwordHash,
      releaseAuthorization: release.value,
      linkedinUrl: linkedin.url,
      noLinkedin: linkedin.none,
      termsAcceptedAt: new Date(),
      emailVerifiedAt: null,
      emailVerificationToken: emailToken,
      emailVerificationExpires: Date.now() + 48 * 60 * 60 * 1000,
      resumeParsingStatus: req.file ? 'pending' : 'none',
      onboarding: { required: true },
      source: (req.session && req.session.src) || null
    });

    await candidate.save();
    require('../services/signupAlert').notifyNewSignup('candidate', candidate);

    // Reserve their PreCheckd mail address (alias@in.precheckd.com). A failure
    // here must never block signup; the backfill script and the inbound code
    // both create a missing alias on demand.
    ensureMailAlias('candidate', candidate).catch((aliasError) => {
      console.error('Failed to assign candidate mail alias:', aliasError);
    });

    delete req.session.recruiterId;
    req.session.candidateId = candidate._id.toString();
    req.session.candidatePhone = normalizedPhone;

    const code = generateSixDigitCode();
    req.session.candidatePhoneVerificationCode = code;
    req.session.candidatePhoneVerificationExpires = Date.now() + 10 * 60 * 1000;

    try {
      await sendVerificationCode(normalizedPhone, code);
      if (MOCK_SMS) {
        console.log(`SMS mocked for ${normalizedPhone} — use code ${code} or 123456`);
      } else {
        console.log('SMS sent successfully to', normalizedPhone);
      }
    } catch (smsError) {
      console.error('Failed to send SMS:', smsError);
      return res.status(500).json({ error: 'Failed to send verification code. Please check your phone number and try again.' });
    }

    sendCandidateVerificationLink(candidate.email, candidate.firstName, emailToken).catch((err) => {
      console.error('Failed to send candidate verification email:', err);
    });

    if (req.file) {
      processResumeInBackground(candidate._id.toString(), req.file);
    }

    res.json({
      success: true,
      candidateId: candidate._id,
      hasResume: Boolean(req.file),
      message: MOCK_SMS
        ? `[TEST MODE] Verification code sent to ${normalizedPhone} (use 123456)`
        : `Verification code sent to ${normalizedPhone}`
    });
  } catch (error) {
    console.error('Error during candidate signup:', error);
    res.status(500).json({ error: 'Failed to complete signup' });
  }
});

router.post('/resend-code', async (req, res) => {
  try {
    // At signup the phone is in the session; from the profile page (skipped at signup) it is the account's own number.
    let phone = req.session.candidatePhone;
    if (!phone && req.session.candidateId) {
      const c = await Candidate.findById(req.session.candidateId).select('phone isPhoneVerified');
      if (c && !c.isPhoneVerified) phone = c.phone;
    }

    if (!phone) {
      return res.status(400).json({ error: 'No phone on file' });
    }
    if (req.session.lastCodeSentAt && Date.now() - req.session.lastCodeSentAt < 25 * 1000) {
      return res.status(429).json({ error: 'Please wait a few seconds before asking for another code.' });
    }
    req.session.lastCodeSentAt = Date.now();

    const code = generateSixDigitCode();
    req.session.candidatePhoneVerificationCode = code;
    req.session.candidatePhoneVerificationExpires = Date.now() + 10 * 60 * 1000;

    await sendVerificationCode(phone, code);

    res.json({
      success: true,
      message: MOCK_SMS
        ? `[TEST MODE] Verification code resent to ${phone} (use 123456)`
        : `Verification code resent to ${phone}`
    });
  } catch (error) {
    console.error('Error resending candidate code:', error);
    res.status(500).json({ error: 'Failed to resend code' });
  }
});

router.post('/verify-phone', async (req, res) => {
  try {
    const { code } = req.body;
    const candidateId = req.session.candidateId;
    const expectedCode = req.session.candidatePhoneVerificationCode;
    const expiresAt = req.session.candidatePhoneVerificationExpires;

    if (!code) {
      return res.status(400).json({ error: 'Missing code' });
    }

    if (!candidateId) {
      return res.status(400).json({ error: 'No active candidate session' });
    }

    if (!expectedCode || !expiresAt) {
      return res.status(400).json({ success: false, message: 'No verification code on file. Please request a new one.' });
    }

    if (Date.now() > expiresAt) {
      return res.status(400).json({ success: false, message: 'Verification code has expired. Please request a new one.' });
    }

    const isMockBypass = MOCK_SMS && code === '123456';

    if (code !== expectedCode && !isMockBypass) {
      return res.status(400).json({ success: false, message: 'Incorrect verification code. Please try again.' });
    }

    await Candidate.findByIdAndUpdate(candidateId, {
      isPhoneVerified: true,
      phoneVerifiedAt: new Date()
    });

    delete req.session.candidatePhoneVerificationCode;
    delete req.session.candidatePhoneVerificationExpires;

    res.json({ success: true, message: 'Phone verified successfully' });
  } catch (error) {
    console.error('Error verifying candidate phone OTP:', error);
    res.status(500).json({ error: 'Failed to verify code' });
  }
});

router.get('/verify-email', async (req, res) => {
  try {
    const { token } = req.query;

    if (!token) {
      return res.status(400).send('Missing verification token.');
    }

    const candidate = await Candidate.findOne({ emailVerificationToken: token });

    if (!candidate) {
      return res.status(400).send('Invalid or already-used verification link.');
    }

    if (candidate.emailVerificationExpires && Date.now() > candidate.emailVerificationExpires) {
      return res.status(400).send('This verification link has expired. Please request a new one from your profile.');
    }

    candidate.emailVerifiedAt = new Date();
    candidate.emailVerificationToken = null;
    candidate.emailVerificationExpires = null;
    await candidate.save();

    delete req.session.recruiterId;
    req.session.candidateId = candidate._id.toString();
    res.redirect(`/candidate/${candidate.slug}`);
  } catch (error) {
    console.error('Error verifying candidate email:', error);
    res.status(500).send('Something went wrong verifying your email.');
  }
});

// POST /api/candidate/resend-verification-email — candidate-triggered
// resend, for when the original signup email was missed or lost. Only
// works if email isn't already verified; generates a fresh token so any
// old, possibly-expired link stops working once a new one is issued.
router.post('/resend-verification-email', async (req, res) => {
  try {
    const candidateId = req.session.candidateId;

    if (!candidateId) {
      return res.status(403).json({ error: 'You must be logged in to do this.' });
    }

    const candidate = await Candidate.findById(candidateId);
    if (!candidate) {
      return res.status(404).json({ error: 'Candidate not found.' });
    }

    if (candidate.emailVerifiedAt) {
      return res.status(400).json({ error: 'Your email is already verified.' });
    }

    const emailToken = generateVerificationToken();
    candidate.emailVerificationToken = emailToken;
    candidate.emailVerificationExpires = Date.now() + 48 * 60 * 60 * 1000;
    await candidate.save();

    await sendCandidateVerificationLink(candidate.email, candidate.firstName, emailToken);

    res.json({ success: true, message: `Verification email resent to ${candidate.email}.` });
  } catch (error) {
    console.error('Error resending candidate verification email:', error);
    res.status(500).json({ error: 'Failed to resend verification email. Please try again.' });
  }
});

router.get('/resume-status', async (req, res) => {
  try {
    const candidateId = req.session.candidateId;
    if (!candidateId) {
      return res.status(400).json({ error: 'No active candidate session' });
    }

    const candidate = await Candidate.findById(candidateId);
    if (!candidate) {
      return res.status(404).json({ error: 'Candidate not found' });
    }

    res.json({
      status: candidate.resumeParsingStatus,
      bio: candidate.bio,
      workHistory: candidate.workHistory,
      educationHistory: candidate.educationHistory,
      certifications: candidate.certifications
    });
  } catch (error) {
    console.error('Error checking resume status:', error);
    res.status(500).json({ error: 'Failed to check resume status' });
  }
});

router.post('/save-profile-details', async (req, res) => {
  try {
    const candidateId = req.session.candidateId;
    if (!candidateId) {
      return res.status(400).json({ error: 'No active candidate session' });
    }

    const { bio, workHistory, educationHistory, certifications, dob, priorNames } = req.body;

    const candidate = await Candidate.findById(candidateId);
    if (!candidate) {
      return res.status(404).json({ error: 'Candidate not found' });
    }

    candidate.bio = bio && bio.trim() ? bio.trim().slice(0, 1000) : null;
    candidate.workHistory = require('../services/jobClaims').guardSubmitted(workHistory, candidate.workHistory);
    candidate.educationHistory = require('../services/educationGuard').guardSubmitted(educationHistory, candidate.educationHistory);
    {
      // A date of birth is needed only to find a school record, so it is asked only when a degree is listed.
      const educationDob = require('../services/educationDob');
      if (candidate.educationHistory.length) {
        const clean = educationDob.validate(dob);
        if (!clean && !candidate.verificationDob) return res.status(400).json({ error: 'Enter a valid date of birth so we can verify your degree.' });
        if (clean) candidate.verificationDob = clean;
        candidate.verificationPriorNames = priorNames && String(priorNames).trim() ? String(priorNames).trim().slice(0, 120) : candidate.verificationPriorNames;
      } else { candidate.verificationDob = null; candidate.verificationPriorNames = null; }
      await require('../services/schools').link(candidate.educationHistory);
    }

    if (Array.isArray(certifications)) {
      const existingByName = new Map(
        (candidate.certifications || []).map((c) => [c.name.toLowerCase(), c])
      );

      candidate.certifications = certifications
        .filter((c) => c && c.name && c.name.trim())
        .map((c) => {
          const existing = existingByName.get(c.name.trim().toLowerCase());
          const credentialId = c.credentialId && c.credentialId.trim() ? c.credentialId.trim() : null;

          if (existing && existing.credentialId === credentialId) {
            return existing;
          }

          return {
            name: c.name.trim(),
            credentialId,
            verified: false,
            verifiedAt: null
          };
        });
    }

    await candidate.save();

    res.json({ success: true });
  } catch (error) {
    console.error('Error saving candidate profile details:', error);
    res.status(500).json({ error: 'Failed to save profile details' });
  }
});

router.post('/create-identity-session', async (req, res) => {
  try {
    const candidateId = req.session.candidateId;

    if (!candidateId) {
      return res.status(400).json({ error: 'No active candidate session' });
    }

    const candidate = await Candidate.findById(candidateId);
    if (!candidate) {
      return res.status(404).json({ error: 'Candidate not found' });
    }

    // Payment comes before the ID check (each check costs us money).
    if (!require('../services/membership').isMember(candidate)) {
      return res.status(402).json({ error: 'Choose a plan before verifying your identity.', paymentRequired: true });
    }

    if (MOCK_IDENTITY) {
      console.log(`[MOCK IDENTITY] Skipping real Stripe session for ${candidate.email}`);
      return res.json({
        success: true,
        mock: true,
        clientSecret: null,
        sessionId: 'mock-session'
      });
    }

    const stripeKey = process.env.STRIPE_SECRET_KEY;
    const stripe = require('stripe')(stripeKey);

    // Reuse a session they have not touched yet (a page refresh must not use up an attempt).
    if (candidate.stripeVerificationSessionId) {
      try {
        const existing = await stripe.identity.verificationSessions.retrieve(candidate.stripeVerificationSessionId);
        if (existing.status === 'requires_input' && !existing.last_error) {
          return res.json({ success: true, clientSecret: existing.client_secret, sessionId: existing.id });
        }
      } catch (e) { /* fall through and make a new one */ }
    }
    // The fee is not refunded once the check has run, so the number of checks is capped.
    if ((candidate.idSessionsCreated || 0) >= 2) {
      return res.status(403).json({ error: 'You have used both ID check attempts. Please contact support and we will look at it with you.' });
    }
    candidate.idSessionsCreated = (candidate.idSessionsCreated || 0) + 1;

    const verificationSession = await stripe.identity.verificationSessions.create({
      type: 'document',
      options: {
        document: {
          require_matching_selfie: true
        }
      },
      metadata: {
        candidateId: candidateId,
        email: candidate.email,
        name: `${candidate.firstName} ${candidate.lastName}`
      }
    });

    candidate.stripeVerificationSessionId = verificationSession.id;
    await candidate.save();

    res.json({
      success: true,
      clientSecret: verificationSession.client_secret,
      sessionId: verificationSession.id
    });
  } catch (error) {
    console.error('Error creating candidate identity session:', error);
    res.status(500).json({ error: 'Failed to create identity verification session' });
  }
});

router.post('/verify-identity-session', async (req, res) => {
  try {
    const { sessionId } = req.body;
    const candidateId = req.session.candidateId;

    if (!candidateId) {
      return res.status(400).json({ error: 'Missing candidate session' });
    }

    const candidate = await Candidate.findById(candidateId);
    if (!candidate) {
      return res.status(404).json({ error: 'Candidate not found' });
    }

    // MOCK_IDENTITY is the only thing allowed to skip a real Stripe check —
    // it's a server-side env var, not client input. sessionId === 'mock-session'
    // used to be checked on its own too, which meant anyone could POST that
    // literal string and get marked fully identity + facial-recognition
    // verified for free, with no real check at all, regardless of
    // MOCK_IDENTITY. Fixed: client input can never grant verification by
    // itself.
    if (MOCK_IDENTITY) {
      console.log(`[MOCK IDENTITY] Marking ${candidate.email} as identity-verified without a real Stripe check`);
      candidate.isIdentityVerified = true;
      candidate.identityVerifiedAt = new Date();
      candidate.facialRecognitionVerifiedAt = new Date();
      candidate.status = 'candidate';
      await candidate.save();

      return res.json({
        success: true,
        slug: candidate.slug,
        resumeParsingStatus: candidate.resumeParsingStatus
      });
    }

    const stripeKey = process.env.STRIPE_SECRET_KEY;
    const stripe = require('stripe')(stripeKey);

    const verificationSession = await stripe.identity.verificationSessions.retrieve(sessionId, {
      expand: ['verified_outputs']
    });

    if (verificationSession.status === 'verified') {
      const rawDocFirstName = (verificationSession.verified_outputs?.first_name || '').trim();
      const docFirstName = properName(rawDocFirstName.split(/\s+/)[0] || '');
      const docLastName = properName((verificationSession.verified_outputs?.last_name || '').trim());

      if (docFirstName && docLastName) {
        candidate.firstName = docFirstName;
        candidate.lastName = docLastName;
      }

      candidate.isIdentityVerified = true;
      candidate.identityVerifiedAt = new Date();
      candidate.facialRecognitionVerifiedAt = new Date();
      candidate.status = 'candidate';
      await candidate.save();

      res.json({
        success: true,
        slug: candidate.slug,
        resumeParsingStatus: candidate.resumeParsingStatus
      });
    } else if (verificationSession.status === 'requires_input') {
      res.status(400).json({
        success: false,
        message: 'Verification incomplete. Please try again.'
      });
    } else {
      res.status(400).json({
        success: false,
        message: `Verification failed with status: ${verificationSession.status}`
      });
    }
  } catch (error) {
    console.error('Error verifying candidate identity session:', error);
    res.status(500).json({ error: 'Failed to verify identity session' });
  }
});

router.post('/connect', async (req, res) => {
  try {
    const candidateId = req.session.candidateId;
    const recruiterSlug = req.session.candidateRecruiterSlug;
    const { note } = req.body;

    if (!candidateId) {
      return res.status(400).json({ error: 'You must be logged in to send a connection request.' });
    }

    if (!recruiterSlug) {
      return res.status(400).json({ error: 'No recruiter selected.' });
    }

    const candidate = await Candidate.findById(candidateId);
    if (!candidate || !candidate.isPhoneVerified || !candidate.isIdentityVerified) {
      return res.status(403).json({ error: 'Please complete verification before contacting recruiters.' });
    }

    const recruiter = await Recruiter.findOne({ slug: recruiterSlug, isActive: true, isSuspended: { $ne: true } });
    if (!recruiter) {
      return res.status(404).json({ error: 'Recruiter not found.' });
    }

    const existingRequest = await ConnectionRequest.findOne({
      candidateId: candidate._id,
      recruiterId: recruiter._id,
      status: { $in: ['pending', 'accepted'] }
    });

    if (existingRequest) {
      return res.json({
        success: true,
        alreadySent: true,
        recruiterName: `${recruiter.firstName} ${recruiter.lastName}`
      });
    }

    const trimmedNote = note && note.trim() ? note.trim().slice(0, 500) : null;

    await ConnectionRequest.create({
      candidateId: candidate._id,
      recruiterId: recruiter._id,
      note: trimmedNote
    });
    notify('recruiter', recruiter._id, 'connect_request', 'A candidate wants to connect', '/connections?tab=requests');

    delete req.session.candidateRecruiterSlug;

    res.json({
      success: true,
      alreadySent: false,
      recruiterName: `${recruiter.firstName} ${recruiter.lastName}`
    });
  } catch (error) {
    console.error('Error creating connection request:', error);
    res.status(500).json({ error: 'Failed to send connection request' });
  }
});

module.exports = router;