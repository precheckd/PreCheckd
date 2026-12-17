// "Ask them to get verified" (candidate mail): on an email from a sender PreCheckd could not verify, the member can press
// a button and we send that sender ONE short, neutral invitation to get verified as a recruiter.
//
// Never automatic. A person asks for each one, which is why this is not cold email. Safeguards live here, not in the route:
//   - only for authenticated mail (SPF/DKIM passed), so a forged "From" never makes us email an innocent person
//   - never to no-reply addresses, our own domains, the member's own address, reported or spam-flagged senders
//   - the shared do-not-contact list is honored; the invitation's opt-out link adds the address to it
//   - one invitation per address per 30 days, at most 3 per company domain per 30 days
//   - caps per member per day and for the whole site per day
//   - the email never names the member or quotes their mail
//   - the postal address is required (set OUTREACH_POSTAL_ADDRESS in Render); without it the button does not show
const { Resend } = require('resend');
const MailMessage = require('../models/MailMessage');
const VerifyInvite = require('../models/VerifyInvite');
const Suppression = require('../models/Suppression');
const { isNoReply } = require('./mailReply');
const { verifyChoiceUrl } = require('../utils/outreachToken');
const { brandShell, escapeHtml, FONT } = require('../utils/emailLayout');

const resend = new Resend(process.env.RESEND_API_KEY);
const mock = () => process.env.MOCK_EMAIL === 'true';
const DAY_MS = 24 * 60 * 60 * 1000;
const REPEAT_WINDOW_DAYS = 30;
const DOMAIN_LIMIT = 3;
const MEMBER_DAILY = () => Number(process.env.VERIFY_INVITE_MEMBER_DAILY) || 5;
const SITE_DAILY = () => Number(process.env.VERIFY_INVITE_DAILY_CAP) || 50;
const OWN_DOMAINS = ['in.precheckd.com', 'recruiters.precheckd.com', 'precheckd.com'];
const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

const postalAddress = () => String(process.env.OUTREACH_POSTAL_ADDRESS || '').trim();
const baseUrl = () => process.env.APP_BASE_URL || 'https://precheckd.com';

// The button only shows when the email can legally carry a postal address.
const available = () => Boolean(postalAddress()) || mock();

// Quick checks on the message itself (no database). Returns an error code, or null when the sender can be invited.
function ineligible(message, candidate) {
  if (!message || message.direction !== 'in') return 'not_eligible';
  if (message.senderCheck !== 'unverified' || !message.authenticated) return 'not_eligible';
  if (message.senderReported || message.flagged) return 'not_eligible';
  const to = String(message.fromAddress || '').trim().toLowerCase();
  if (to.length > 254 || !EMAIL_RE.test(to) || isNoReply(to)) return 'not_eligible';
  const domain = to.split('@')[1];
  if (OWN_DOMAINS.includes(domain)) return 'not_eligible';
  if (candidate && to === String(candidate.email || '').toLowerCase()) return 'not_eligible';
  return null;
}

const ERRORS = {
  unavailable: 'This is not switched on yet.',
  not_eligible: 'We can only invite senders whose email we could confirm came from them.',
  not_verified: 'Confirm your email address first, then you can ask senders to get verified.',
  blocked: 'We cannot email this address.',
  duplicate: 'This sender was already invited.',
  domain_cap: 'This company has already been invited recently.',
  member_cap: "You've reached today's limit. Try again tomorrow.",
  site_cap: 'Too many invitations went out today. Try again tomorrow.',
  send_failed: 'The invitation could not be sent. Please try again in a few minutes.'
};

function buildEmail({ choiceUrl }) {
  const joinUrl = `${baseUrl()}/founding-recruiter?src=verify-invite`;
  const postal = postalAddress();
  const text = [
    'Hi,',
    '',
    'A candidate who uses PreCheckd asked us to invite you. PreCheckd candidates can see which recruiters are verified, and the email you recently sent one of them showed as unverified.',
    '',
    'Verified recruiters get a "Verified PreCheckd recruiter" badge on their emails.',
    '',
    `Get verified: ${joinUrl}`,
    '',
    '---',
    'You are getting this one email because a PreCheckd candidate asked us to invite you.',
    `Don't want emails like this? ${choiceUrl}`,
    `PreCheckd, ${postal}`
  ].join('\n');
  const p = (s, extra = '') => `<p style="margin:0 0 14px;font-family:${FONT};font-size:15px;${extra}">${s}</p>`;
  const bodyHtml = [
    p('Hi,'),
    p('A candidate who uses PreCheckd asked us to invite you. PreCheckd candidates can see which recruiters are verified, and the email you recently sent one of them showed as unverified.'),
    p('Verified recruiters get a &ldquo;Verified PreCheckd recruiter&rdquo; badge on their emails.'),
    `<p style="margin:6px 0 18px;"><a href="${joinUrl}" style="display:inline-block;background:#2ECC71;color:#12262B;font-family:${FONT};font-weight:700;font-size:15px;padding:12px 22px;border-radius:8px;text-decoration:none;">Get verified</a></p>`
  ].join('');
  const footerHtml = `You are getting this one email because a PreCheckd candidate asked us to invite you. <a href="${choiceUrl}" style="color:#5B6B70;">Don't want emails like this?</a><br>PreCheckd, ${escapeHtml(postal)}`;
  return { text, html: brandShell({ bodyHtml, preheader: 'A PreCheckd candidate asked us to invite you to get verified', footerHtml }) };
}

// message: the member's received MailMessage; candidate: the member. Returns { ok: true } or { error }.
async function sendInvite({ message, candidate }) {
  if (!available()) return { error: 'unavailable' };
  if (!candidate || !candidate.emailVerifiedAt) return { error: 'not_verified' };
  if (ineligible(message, candidate)) return { error: 'not_eligible' };
  if (message.verifyInviteSentAt) return { error: 'duplicate' };

  const toEmail = String(message.fromAddress).trim().toLowerCase();
  const toDomain = toEmail.split('@')[1];

  if (await Suppression.findOne({ value: { $in: [toEmail, toDomain] } })) return { error: 'blocked' };

  const since = new Date(Date.now() - REPEAT_WINDOW_DAYS * DAY_MS);
  if (await VerifyInvite.findOne({ toEmail, status: 'sent', sentAt: { $gte: since } })) return { error: 'duplicate' };
  if ((await VerifyInvite.countDocuments({ toDomain, status: 'sent', sentAt: { $gte: since } })) >= DOMAIN_LIMIT) return { error: 'domain_cap' };
  const day = new Date(Date.now() - DAY_MS);
  if ((await VerifyInvite.countDocuments({ candidateId: candidate._id, status: 'sent', sentAt: { $gte: day } })) >= MEMBER_DAILY()) return { error: 'member_cap' };
  if ((await VerifyInvite.countDocuments({ status: 'sent', sentAt: { $gte: day } })) >= SITE_DAILY()) return { error: 'site_cap' };

  // Claim the message first, so a double click or a second tab cannot send two.
  const claimed = await MailMessage.findOneAndUpdate({ _id: message._id, verifyInviteSentAt: null }, { $set: { verifyInviteSentAt: new Date() } });
  if (!claimed) return { error: 'duplicate' };
  const release = () => MailMessage.updateOne({ _id: message._id }, { $set: { verifyInviteSentAt: null } }).catch(() => {});

  const doc = await VerifyInvite.create({ candidateId: candidate._id, messageId: message._id, toEmail, toDomain, status: 'failed' });
  const mail = buildEmail({ choiceUrl: verifyChoiceUrl(doc._id) });
  const subject = 'A PreCheckd candidate asked you to get verified';

  if (mock()) {
    console.log(`[MOCK EMAIL] verify invite to ${toEmail} | ${subject}`);
  } else {
    const { data, error } = await resend.emails.send({
      from: 'PreCheckd <noreply@precheckd.com>',
      to: toEmail,
      subject,
      text: mail.text,
      html: mail.html,
      headers: { 'List-Unsubscribe': `<${verifyChoiceUrl(doc._id)}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
    });
    if (error) {
      console.error('[verify-invite] send failed:', error.message || error.name);
      await release();
      return { error: 'send_failed' };
    }
    doc.emailId = data && data.id ? data.id : null;
  }
  doc.status = 'sent';
  doc.sentAt = new Date();
  await doc.save();
  return { ok: true };
}

// The recipient's opt-out: the address goes on the shared do-not-contact list.
async function stopEmails(inviteId) {
  const doc = await VerifyInvite.findById(inviteId);
  if (!doc) return false;
  await Suppression.updateOne(
    { value: doc.toEmail },
    { $setOnInsert: { value: doc.toEmail, type: 'address', reason: 'opt_out', note: 'Stopped emails via a "get verified" invitation link' } },
    { upsert: true }
  );
  if (!doc.stoppedAt) { doc.stoppedAt = new Date(); await doc.save(); }
  return true;
}

module.exports = { available, ineligible, sendInvite, stopEmails, buildEmail, ERRORS, DOMAIN_LIMIT };
