const { properName } = require('../utils/properName');
const { Resend } = require('resend');
const crypto = require('crypto');
const { brandShell, emailButton, escapeHtml } = require('../utils/emailLayout');

const resend = new Resend(process.env.RESEND_API_KEY);

const MOCK_EMAIL = process.env.MOCK_EMAIL === 'true';

// Every send in this file goes through here instead of calling
// resend.emails.send directly — with MOCK_EMAIL=true, nothing actually
// goes out, it just logs to the console. Use this during testing so you
// can use made-up/fake "reported" addresses without emailing real people,
// the same way MOCK_SMS/MOCK_IDENTITY already work for phone/identity.
// Every email gets the PreCheckd look. Bodies written as plain fragments
// (<p>...</p>) are wrapped in the branded layout here, so a new email can never
// go out unbranded; bodies that already are full branded documents pass through.
function brandedHtml(html, subject) {
  if (/^\s*<!doctype/i.test(html || '')) return html;
  const body = String(html || '')
    .replace(/<a href=/g, '<a style="color:#1B8A4B;font-weight:600;" href=')
    .replace(/<p>/g, '<p style="margin:0 0 14px;">');
  return brandShell({
    bodyHtml: body,
    preheader: subject || '',
    footerHtml: 'This is an automated message from PreCheckd.'
  });
}

// Plain-text twin of an HTML email (mail without one scores worse with spam filters). Links keep their address.
function htmlToText(html) {
  return String(html || '')
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, label) => {
      const t = label.replace(/<[^>]+>/g, '').trim();
      return /^https?:/i.test(href) && t && t !== href ? `${t} (${href})` : (t || href);
    })
    .replace(/<\/(p|div|h[1-6]|tr|li|table)>/gi, '\n\n').replace(/<br\s*\/?>/gi, '\n').replace(/<\/td>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&rsquo;/g, "'").replace(/&ldquo;|&rdquo;/g, '"').replace(/&middot;/g, '-')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Names are often stored in ALL CAPS (or all lower case); all caps in a subject line reads as spam. Fix only those two cases,
// so "McDonald" and "van der Berg" typed by a person are left alone.
const NAME_PARTICLES = new Set(['van', 'von', 'der', 'den', 'de', 'del', 'della', 'di', 'da', 'dos', 'du', 'la', 'le', 'bin', 'al']);
function niceName(name) {
  const raw = String(name || '').trim();
  if (!raw || (raw !== raw.toUpperCase() && raw !== raw.toLowerCase())) return raw;
  return raw.toLowerCase().split(/(\s+)/).map((w, i) => {
    if (/^\s+$/.test(w) || !w) return w;
    if (i > 0 && NAME_PARTICLES.has(w)) return w;
    return w.replace(/(^|[-'\u2019.])([a-z])/g, (m, a, b) => a + b.toUpperCase()).replace(/^Mc([a-z])/, (m, c) => 'Mc' + c.toUpperCase());
  }).join('');
}

// "Jane Doe via PreCheckd" sender name for mail sent on someone's behalf. The address stays ours; the person's own email is never shown.
function viaSender(name) {
  const clean = String(name || '').replace(/[\r\n"<>,;:@\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return clean ? `${clean} via PreCheckd <noreply@precheckd.com>` : 'PreCheckd <noreply@precheckd.com>';
}
const THIRD_PARTY_REPLY_TO = () => process.env.CHECKIN_REPLY_TO || 'kent@precheckd.com';

async function sendEmail(rawParams) {
  const params = { ...rawParams, html: brandedHtml(rawParams.html, rawParams.subject) };
  if (!params.text) params.text = htmlToText(params.html);
  if (MOCK_EMAIL) {
    console.log(`[MOCK EMAIL] To: ${params.to} | Subject: ${params.subject}`);
    console.log(params.html);
    return { mock: true };
  }

  const result = await resend.emails.send(params);
  // Resend reports most failures (bad key, unverified domain, blocked address) as { error } instead of throwing,
  // so without this line a failed send is invisible. Log who and what, never the body.
  if (result && result.error) console.error(`[EMAIL FAILED] To: ${params.to} | Subject: ${params.subject} | ${result.error.name || ''} ${result.error.message || ''}`);
  return result;
}

function generateVerificationToken() {
  return crypto.randomBytes(32).toString('hex');
}

function generateSixDigitCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

async function sendVerificationEmail(toEmail, firstName, token) {
  const verifyUrl = `${process.env.APP_BASE_URL}/api/founding-recruiter/verify-email?token=${token}`;

  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject: 'Verify your email for PreCheckd',
    html: `
      <p>Hi ${properName(firstName)},</p>
      <p>Click the link below to verify your email address for your PreCheckd profile:</p>
      <p><a href="${verifyUrl}">${verifyUrl}</a></p>
      <p>This link expires in 48 hours. If you didn't sign up for PreCheckd, you can safely ignore this email.</p>
      <p>If our emails ever land in spam, add noreply@precheckd.com to your contacts so they reach you.</p>
    `,
  });
}

// Used three ways, all through the same /reset-password/:token page:
//   1. A recruiter or candidate who clicked "Forgot password"
//   2. An account created before passwords existed, getting its one-time
//      migration link to set a password for the first time
//   3. (future) A claim-account invite, once that flow is built
async function sendPasswordResetEmail(toEmail, firstName, token, { isFirstTime = false } = {}) {
  const resetUrl = `${process.env.APP_BASE_URL}/reset-password/${token}`;

  const subject = isFirstTime ? 'Set your PreCheckd password' : 'Reset your PreCheckd password';
  const intro = isFirstTime
    ? `We've moved to password-based logins. Click below to set a password for your PreCheckd account:`
    : `Click the link below to set a new password for your PreCheckd account:`;

  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject,
    html: `
      <p>Hi ${properName(firstName)},</p>
      <p>${intro}</p>
      <p><a href="${resetUrl}">${resetUrl}</a></p>
      <p>This link expires in 30 minutes and can only be used once. If you didn't request this, you can safely ignore this email.</p>
    `,
  });
}

async function sendCandidateVerificationLink(toEmail, firstName, token) {
  const verifyUrl = `${process.env.APP_BASE_URL}/api/candidate/verify-email?token=${token}`;

  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject: 'Verify your email for PreCheckd',
    html: `
      <p>Hi ${properName(firstName)},</p>
      <p>Click the link below to verify your email address for your PreCheckd profile:</p>
      <p><a href="${verifyUrl}">${verifyUrl}</a></p>
      <p>This link expires in 48 hours. If you didn't sign up for PreCheckd, you can safely ignore this email.</p>
      <p>If our emails ever land in spam, add noreply@precheckd.com to your contacts so they reach you.</p>
    `,
  });
}

async function sendConnectionAcceptedEmail(candidateEmail, candidateFirstName, recruiterName) {
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: candidateEmail,
    subject: `${recruiterName} accepted your connection request`,
    html: `
      <p>Hi ${properName(candidateFirstName)},</p>
      <p><strong>${recruiterName}</strong> accepted your connection request on PreCheckd.</p>
      <p>You can now message them directly through your PreCheckd inbox.</p>
    `,
  });
}

async function sendConnectionDeclinedEmail(candidateEmail, candidateFirstName, recruiterName) {
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: candidateEmail,
    subject: `Update on your connection request`,
    html: `
      <p>Hi ${properName(candidateFirstName)},</p>
      <p><strong>${recruiterName}</strong> declined your connection request on PreCheckd.</p>
      <p>Don't be discouraged — keep browsing and connecting with other verified recruiters.</p>
    `,
  });
}

// Recruiter-facing counterparts to sendConnectionAcceptedEmail/
// sendConnectionDeclinedEmail above, for when the CANDIDATE is the one
// responding — i.e. the connection request was recruiter-initiated
// (via /candidate-search), so the recruiter is the party waiting on a
// decision rather than the one who made it.
async function sendRecruiterConnectionAcceptedEmail(recruiterEmail, recruiterFirstName, candidateDisplayName) {
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: recruiterEmail,
    subject: `${candidateDisplayName} accepted your connection request`,
    html: `
      <p>Hi ${properName(recruiterFirstName)},</p>
      <p><strong>${candidateDisplayName}</strong> accepted your connection request on PreCheckd.</p>
      <p>You can now view their full profile and message them directly through your PreCheckd dashboard.</p>
    `,
  });
}

async function sendRecruiterConnectionDeclinedEmail(recruiterEmail, recruiterFirstName, candidateDisplayName) {
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: recruiterEmail,
    subject: `Update on your connection request`,
    html: `
      <p>Hi ${properName(recruiterFirstName)},</p>
      <p><strong>${candidateDisplayName}</strong> declined your connection request on PreCheckd.</p>
    `,
  });
}

async function sendNewMessageEmail(toEmail, recipientFirstName, senderName, subject) {
  const inboxUrl = `${process.env.APP_BASE_URL}/messages`;

  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject: subject ? `New message: ${subject}` : `You have a new message on PreCheckd`,
    html: `
      <p>Hi ${properName(recipientFirstName)},</p>
      <p><strong>${senderName}</strong> sent you a message on PreCheckd.</p>
      <p><a href="${inboxUrl}">View it in your inbox</a></p>
    `,
  });
}

// Daily digest of unread messages. Deliberately names who they're from and
// how many, never what they said — the point is to bring people back to the
// site, and message content doesn't belong in email.
async function sendMessageDigestEmail(toEmail, recipientFirstName, senders) {
  const inboxUrl = `${process.env.APP_BASE_URL}/messages`;
  const total = senders.reduce((sum, s) => sum + s.count, 0);
  const escape = (str) => String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const lines = senders
    .map((s) => `<li><strong>${escape(s.name)}</strong> — ${s.count} unread message${s.count === 1 ? '' : 's'}</li>`)
    .join('');

  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject: total === 1 ? 'You have an unread message on PreCheckd' : `You have ${total} unread messages on PreCheckd`,
    html: `
      <p>Hi ${escape(properName(recipientFirstName))},</p>
      <p>You have messages waiting on PreCheckd:</p>
      <ul>${lines}</ul>
      <p><a href="${inboxUrl}">Open your inbox</a> to read and reply — conversations stay on PreCheckd, where your verified identity protects you.</p>
    `,
  });
}

// Heads-up that one or more certifications are expiring (or just expired).
// `certs` is [{ name, daysLeft, expiresOn: "YYYY-MM-DD" }]. Links to Edit
// Profile, where the "Check for new certifications" button picks up a
// renewal from Credly.
async function sendCertExpiryReminderEmail(toEmail, firstName, slug, certs) {
  const editUrl = `${process.env.APP_BASE_URL}/candidate/${slug}/edit`;
  const escape = (str) => String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const formatDate = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', {
    year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC'
  });
  const when = (c) => {
    if (c.daysLeft > 1) return `expires in ${c.daysLeft} days (${formatDate(c.expiresOn)})`;
    if (c.daysLeft === 1) return `expires tomorrow (${formatDate(c.expiresOn)})`;
    if (c.daysLeft === 0) return `expires today (${formatDate(c.expiresOn)})`;
    return `expired on ${formatDate(c.expiresOn)}`;
  };

  const sorted = [...certs].sort((a, b) => a.daysLeft - b.daysLeft);
  const first = sorted[0];
  const subject = sorted.length === 1
    ? `Your ${first.name} certification ${when(first).split(' (')[0]}`
    : `${sorted.length} of your certifications are expiring soon`;

  const badge = (c) => {
    const label = c.daysLeft < 0 ? 'Expired'
      : c.daysLeft === 0 ? 'Today'
      : c.daysLeft === 1 ? '1 day left'
      : `${c.daysLeft} days left`;
    const [bg, fg] = c.daysLeft < 0 ? ['#FDECEA', '#B3261E'] : c.daysLeft <= 7 ? ['#FFF3DC', '#9A5B00'] : ['#E8F6EE', '#1B7F4B'];
    return `<span style="display:inline-block;background:${bg};color:${fg};font-size:12px;font-weight:700;padding:3px 10px;border-radius:999px;">${label}</span>`;
  };

  const cards = sorted.map((c) => `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 10px;border:1px solid #DDE5E7;border-left:4px solid ${c.daysLeft < 0 ? '#B3261E' : c.daysLeft <= 7 ? '#E59A1A' : '#2ECC71'};border-radius:8px;"><tr>
      <td style="padding:12px 14px;">
        <div style="font-weight:700;font-size:16px;color:#1F2A2E;">${escape(c.name)}</div>
        <div style="font-size:13px;color:#6B7B80;margin-top:2px;">${c.daysLeft < 0 ? 'Expired' : 'Expires'} ${formatDate(c.expiresOn)}</div>
      </td>
      <td align="right" style="padding:12px 14px;white-space:nowrap;vertical-align:middle;">${badge(c)}</td>
    </tr></table>`).join('');

  const headline = sorted.length === 1
    ? (first.daysLeft < 0 ? 'Your certification has expired' : 'Your certification is expiring soon')
    : 'Your certifications are expiring soon';

  const bodyHtml = `
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#1B7F4B;">Certification reminder</p>
    <h1 style="margin:0 0 16px;font-size:22px;line-height:1.25;color:#1F2A2E;">${headline}</h1>
    <p style="margin:0 0 16px;">Hi ${escape(properName(firstName))}, a quick heads-up about your profile:</p>
    ${cards}
    <p style="margin:16px 0 0;">Keeping your certifications current keeps your verified profile strong. Once a certification expires, it no longer shows as verified to recruiters.</p>
    ${emailButton(editUrl, 'Update my certifications')}
    <p style="margin:14px 0 0;font-size:14px;color:#4A5A5F;">Already renewed? Open Edit Profile and use <em>Check for new certifications</em> (or update the date) and we&rsquo;ll pick it up.</p>`;

  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject,
    html: brandShell({
      bodyHtml,
      preheader: sorted.length === 1
        ? `${first.name} ${when(first).split(' (')[0]}. Keep your verified profile current.`
        : `${sorted.length} certifications need attention to stay verified.`,
      footerHtml: 'You are receiving this because a certification on your PreCheckd profile is expiring.',
    }),
  });
}

// A skills-test notice (results ready, review outcome, retake open, ...). `notice` is
// { subject, headline, paragraphs[], button, reminder }. Never carries scores or review reasons.
// Membership notices (started, payment trouble, cancelled, ended). Text comes from services/billingEmails.js.
async function sendBillingNoticeEmail(toEmail, firstName, notice) {
  const bodyHtml = `
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#1B7F4B;">Membership</p>
    <h1 style="margin:0 0 16px;font-size:22px;line-height:1.25;color:#1F2A2E;">${escapeHtml(notice.headline)}</h1>
    <p style="margin:0 0 14px;">Hi ${escapeHtml(properName(firstName))},</p>
    ${notice.paragraphs.map((t) => `<p style="margin:0 0 14px;">${escapeHtml(t)}</p>`).join('')}
    ${emailButton(notice.url, notice.button)}`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject: notice.subject,
    html: brandShell({ bodyHtml, preheader: notice.headline, footerHtml: 'You are receiving this because of your PreCheckd membership.' })
  });
}

async function sendSkillNoticeEmail(toEmail, firstName, slug, notice) {
  const url = `${process.env.APP_BASE_URL || 'https://precheckd.com'}/candidate/${slug}/skills`;
  const bodyHtml = `
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#1B7F4B;">Skills</p>
    <h1 style="margin:0 0 16px;font-size:22px;line-height:1.25;color:#1F2A2E;">${escapeHtml(notice.headline)}</h1>
    <p style="margin:0 0 14px;">Hi ${escapeHtml(properName(firstName))},</p>
    ${notice.paragraphs.map((t) => `<p style="margin:0 0 14px;">${escapeHtml(t)}</p>`).join('')}
    ${emailButton(url, notice.button)}`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject: notice.subject,
    html: brandShell({
      bodyHtml,
      preheader: notice.headline,
      footerHtml: notice.reminder
        ? 'You are receiving this because of a skills test on your PreCheckd account. You can turn these reminders off on your Skills page.'
        : 'You are receiving this because of a skills test on your PreCheckd account.'
    })
  });
}

// Generic nudge to a candidate that PreCheckd Verification wrote to them. Never says what about: the details
// are only in their PreCheckd inbox, which is also the one place we ask for anything.
async function sendVerificationNoticeEmail(toEmail, firstName, caseId) {
  const url = `${process.env.APP_BASE_URL || 'https://precheckd.com'}/messages/verification/${caseId}`;
  const bodyHtml = `
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#1B7F4B;">Verification</p>
    <h1 style="margin:0 0 16px;font-size:22px;line-height:1.25;color:#1F2A2E;">You have a message from PreCheckd Verification</h1>
    <p style="margin:0 0 14px;">Hi ${escapeHtml(properName(firstName))},</p>
    <p style="margin:0 0 14px;">We sent you a message about an item on your profile. Sign in to read it and reply.</p>
    <p style="margin:0 0 14px;">PreCheckd will never ask you for anything by email. Verification questions are only ever asked in your PreCheckd inbox.</p>
    ${emailButton(url, 'Open my message')}`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject: 'You have a message from PreCheckd Verification',
    html: brandShell({ bodyHtml, preheader: 'Open your PreCheckd inbox to read it', footerHtml: 'You are receiving this because we are verifying an item on your PreCheckd profile.' })
  });
}

// Asks an employer or school to confirm one entry. Facts only, nothing sensitive requested. Replies go to
// VERIFICATION_REPLY_TO (a mailbox staff read).
async function sendEmployerVerificationEmail({ to, contactName, kind, candidateName, subject, detail, dates, attempt, authorizedOn = null, pdf = null, dob = null, priorNames = null, dobPending = false, confirmUrl = null }) {
  candidateName = niceName(candidateName);
  contactName = niceName(contactName);
  const isWork = kind === 'workHistory';
  const lines = [
    `${candidateName} has asked PreCheckd to confirm the following${isWork ? ' employment' : ' education'} ${isWork ? 'with your organization' : 'at your institution'}:`
  ];
  const factHtml = [[isWork ? 'Job title' : 'Degree', detail], ['Dates', dates], [isWork ? 'Employer' : 'School', subject], ['Date of birth', dob], ['Other names', priorNames]]
    .filter((r) => r[1]).map((r) => `<tr><td style="padding:2px 14px 2px 0;color:#5A6B70;">${escapeHtml(r[0])}</td><td style="padding:2px 0;font-weight:600;">${escapeHtml(r[1])}</td></tr>`).join('');
  const reply = process.env.VERIFICATION_REPLY_TO || 'verifications@precheckd.com';
  const phone = process.env.VERIFICATION_PHONE || '(855) 243-2578';
  const bodyHtml = `
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#1B7F4B;">Verification request</p>
    <h1 style="margin:0 0 16px;font-size:22px;line-height:1.25;color:#1F2A2E;">${isWork ? 'Can you confirm an employment record?' : 'Can you confirm an education record?'}</h1>
    <p style="margin:0 0 14px;">${contactName ? `Hello ${escapeHtml(contactName)},` : (isWork ? 'Hello,' : 'Dear Office of the Registrar,')}</p>
    <p style="margin:0 0 14px;">${escapeHtml(lines[0])}</p>
    <table style="margin:0 0 14px;font-size:15px;">${factHtml}</table>
    <p style="margin:0 0 14px;">Please reply to this email to say whether this is accurate${isWork ? ' (title and dates are all we need)' : ' (degree and graduation date are all we need)'}. We do not need salary, performance or any other personal details, and please do not send any.</p>
    ${confirmUrl ? `<p style="margin:0 0 14px;">Prefer a quick form? You can confirm it here, no account needed:</p>${emailButton(confirmUrl, 'Confirm this record')}` : ''}
    <p style="margin:0 0 14px;">You can also reach us at ${escapeHtml(phone)}. Calls to and from this number are recorded.</p>
    ${authorizedOn ? `<p style="margin:0 0 14px;">${escapeHtml(candidateName)} authorized this request electronically on ${escapeHtml(new Date(authorizedOn).toISOString().slice(0, 10))}.${pdf ? ' The signed authorization is attached.' : ''}</p>` : ''}
    ${dobPending ? '<p style="margin:0 0 14px;">If you need a date of birth or another identifier to find the record, reply to this email and we will send it.</p>' : ''}
    <p style="margin:0 0 14px;">PreCheckd is a service that verifies the facts on a person's profile before recruiters see them. ${attempt > 1 ? 'This is a follow-up to our earlier request.' : ''}</p>`;
  return sendEmail({
    from: 'PreCheckd Verification <noreply@precheckd.com>',
    replyTo: reply,
    to,
    subject: `${isWork ? 'Employment' : 'Education'} verification request: ${candidateName}`,
    ...(pdf ? { attachments: [{ filename: 'authorization.pdf', content: pdf }] } : {}),
    html: brandShell({ bodyHtml, preheader: 'A short fact check, reply to confirm', footerHtml: 'You are receiving this because a person listed your organization on their PreCheckd profile. Reply to this email if it reached you in error.' })
  });
}

// A candidate asked someone for a reference (src/services/referenceRequests.js). Goes to a third party, so it says who asked,
// what happens to the answer, and how to stop these emails for good.
async function sendReferenceRequestEmail({ to, toName, candidateName, message, url, stopUrl, reminder = false }) {
  candidateName = niceName(candidateName);
  toName = niceName(toName);
  const bodyHtml = `
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#1B7F4B;">Reference request</p>
    <h1 style="margin:0 0 16px;font-size:22px;line-height:1.25;color:#1F2A2E;">${reminder ? 'A reminder: ' : ''}${escapeHtml(candidateName)} asked you for a reference</h1>
    <p style="margin:0 0 14px;">Hello ${escapeHtml(toName)},</p>
    <p style="margin:0 0 14px;">${escapeHtml(candidateName)} is on PreCheckd, a hiring platform where recruiters see a person's verified details, and asked whether you would write a short reference about working with them.</p>
    ${message ? `<p style="margin:0 0 14px;padding:10px 14px;background:#F3F6F5;border-radius:6px;">&ldquo;${escapeHtml(message)}&rdquo;</p>` : ''}
    <p style="margin:0 0 14px;">It takes about two minutes: three short questions, no account needed.</p>
    ${emailButton(url, 'Write a reference')}
    <p style="margin:14px 0 14px;font-size:14px;color:#5A6B70;">Our staff read every reference before anyone sees it. Only recruiters ${escapeHtml(candidateName)} has shared their profile with can read it, with your name and job title. It is never public, and you can take it back at any time.</p>
    <p style="margin:0 0 14px;font-size:14px;color:#5A6B70;">Not for you, or you would rather not? <a href="${stopUrl}" style="color:#1B7F4B;">Stop these requests</a>. We will not email you about references again.</p>`;
  return sendEmail({
    from: viaSender(candidateName),
    replyTo: THIRD_PARTY_REPLY_TO(),
    to,
    subject: `${candidateName} asked you for a reference`,
    html: brandShell({ bodyHtml, preheader: 'A two-minute reference, no account needed', footerHtml: 'You are receiving this because someone listed you as a reference on PreCheckd. If it reached you in error, use the link above to stop these requests.' })
  });
}

// A candidate invited a recruiter to see their profile (src/services/profileInvites.js). Goes to a third party, so it says who
// sent it, exactly what the recruiter will and will not see, and how to stop these emails for good.
async function sendProfileInviteEmail({ to, toName, candidateName, message, url, stopUrl, code, existingAccount = false }) {
  candidateName = niceName(candidateName);
  toName = niceName(toName);
  const bodyHtml = `
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#1B7F4B;">Profile invitation</p>
    <h1 style="margin:0 0 16px;font-size:22px;line-height:1.25;color:#1F2A2E;">${escapeHtml(candidateName)} invited you to see their verified profile</h1>
    <p style="margin:0 0 14px;">Hello ${escapeHtml(toName)},</p>
    <p style="margin:0 0 14px;">${escapeHtml(candidateName)} is on PreCheckd, a hiring platform where a person's phone, identity, jobs and education are checked before a recruiter sees them. They chose to share their profile with you and to be able to message you.</p>
    ${message ? `<p style="margin:0 0 14px;padding:10px 14px;background:#F3F6F5;border-radius:6px;">&ldquo;${escapeHtml(message)}&rdquo;</p>` : ''}
    <p style="margin:0 0 14px;">${existingAccount
      ? 'You already have a PreCheckd recruiter account. Log in and open the link below to add them to your list.'
      : 'It takes about two minutes: confirm your phone number and set a password. It is free and you do not need a plan to see this profile and message them.'}</p>
    ${emailButton(url, existingAccount ? 'See the profile' : 'See the profile (free)')}
    <p style="margin:14px 0 14px;font-size:14px;color:#5A6B70;">${escapeHtml(candidateName)}'s invitation code is <b>${escapeHtml(code)}</b>. If you ever have an account and get another invitation, you can enter a code on your PreCheckd candidates page to add that person.</p>
    <p style="margin:0 0 14px;font-size:14px;color:#5A6B70;">Their videos, interview answers, resume and contact details stay private unless they approve sharing them. A free account cannot search other candidates or post jobs.</p>
    <p style="margin:0 0 14px;font-size:14px;color:#5A6B70;">Not for you, or you would rather not hear from us? <a href="${stopUrl}" style="color:#1B7F4B;">Stop these invitations</a>.</p>`;
  return sendEmail({
    from: viaSender(candidateName),
    replyTo: THIRD_PARTY_REPLY_TO(),
    to,
    subject: `${candidateName} invited you to see their verified profile`,
    html: brandShell({ bodyHtml, preheader: 'Free to view. Phone confirmation takes about two minutes.', footerHtml: 'You are receiving this because someone invited you by name on PreCheckd. Use the link above to stop these invitations.' })
  });
}

// A plain alert to the staff mailbox (STAFF_ALERT_EMAIL). Without it the alert is only logged.
async function sendStaffAlertEmail({ subject, headline, paragraphs, buttonUrl, buttonLabel }) {
  const to = process.env.STAFF_ALERT_EMAIL;
  if (!to) { console.log(`[staff alert, no STAFF_ALERT_EMAIL set] ${subject}`); return null; }
  const bodyHtml = `
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#1B7F4B;">Staff</p>
    <h1 style="margin:0 0 16px;font-size:22px;line-height:1.25;color:#1F2A2E;">${escapeHtml(headline)}</h1>
    ${paragraphs.map((t) => `<p style="margin:0 0 14px;">${escapeHtml(t)}</p>`).join('')}
    ${buttonUrl ? emailButton(buttonUrl, buttonLabel || 'Open') : ''}`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to,
    subject,
    html: brandShell({ bodyHtml, preheader: headline, footerHtml: 'Internal alert for PreCheckd staff.' })
  });
}

// --- Weekly candidate emails ---------------------------------------------
// Monday recap and Thursday unread-messages email (services/weeklyEmails.js).
// Names who messages are from and how many, never what they said. Each email
// carries a signed unsubscribe link plus List-Unsubscribe headers.
const { unsubscribeUrl } = require('../utils/emailUnsubscribe');

function weeklyEscape(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function weeklyButton(href, label) {
  return `<p style="margin: 14px 0 0;"><a href="${href}" style="display:inline-block;background:#2ECC71;color:#12262B;font-weight:700;text-decoration:none;padding:10px 18px;border-radius:8px;">${weeklyEscape(label)}</a></p>`;
}

function weeklyShell(firstName, intro, sectionsHtml, unsubUrl, settingsUrl) {
  return brandShell({
    bodyHtml: `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(firstName))},</p>
        ${intro ? `<p style="margin:0 0 6px;">${intro}</p>` : ''}
        ${sectionsHtml}`,
    footerHtml: `You get this email because you have a PreCheckd candidate account.<br>
        <a href="${unsubUrl}" style="color:#6B7B80;">Unsubscribe</a> from these weekly emails, or manage it in <a href="${settingsUrl}" style="color:#6B7B80;">Edit Profile</a>.`,
  });
}

function weeklySection(title, bodyHtml) {
  return `<div style="margin-top:22px;padding-top:16px;border-top:1px solid #E6ECEE;"><div style="font-weight:700;font-size:15px;margin-bottom:6px;">${weeklyEscape(title)}</div>${bodyHtml}</div>`;
}

function senderList(senders) {
  return `<ul style="margin:6px 0 0;padding-left:20px;">${senders
    .map((s) => `<li><strong>${weeklyEscape(s.name)}</strong> — ${s.count} unread message${s.count === 1 ? '' : 's'}</li>`)
    .join('')}</ul>`;
}

function formatWeeklyDate(iso) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// "Jobs you qualify for": the full list, each one a job the candidate can apply to right now.
function weeklyJobsSection(jobs, base) {
  const lines = jobs.map((j) => `<li><a href="${base}${j.path}" style="color:#1B7F4B;font-weight:700;">${weeklyEscape(j.title)}</a> at ${weeklyEscape(j.company)}<br><span style="font-size:14px;color:#52666C;">${weeklyEscape(j.location)} · ${weeklyEscape(j.pay)}</span></li>`).join('');
  return weeklySection('Jobs you qualify for', `<ul style="margin:0;padding-left:20px;">${lines}</ul><p style="margin:8px 0 0;font-size:14px;">You meet every requirement for these, so you can apply right now.</p>${weeklyButton(`${base}/jobs`, 'See all open jobs')}`);
}

async function sendWeeklyRecapEmail(candidate, recap) {
  const base = process.env.APP_BASE_URL;
  const unsubUrl = unsubscribeUrl(candidate._id.toString());
  const settingsUrl = `${base}/candidate/${candidate.slug}/edit`;
  const sections = [];

  if (recap.jobs && recap.jobs.length > 0) sections.push(weeklyJobsSection(recap.jobs, base));

  if (recap.unread.total > 0) {
    sections.push(`<div style="margin-top:14px;background:#F2FAF5;border:1px solid #BFE8CF;border-radius:10px;padding:14px 16px;">
      <div style="font-weight:700;font-size:17px;">You have ${plural(recap.unread.total, 'unread message', 'unread messages')}</div>
      ${senderList(recap.unread.senders)}
      ${weeklyButton(`${base}/mail`, 'Open your Mail')}
    </div>`);
  }

  const waiting = [];
  if (recap.pendingRequests > 0) waiting.push(`<li>${plural(recap.pendingRequests, 'connection request is', 'connection requests are')} waiting for your answer</li>`);
  if (recap.fullAccessRequests > 0) waiting.push(`<li>${plural(recap.fullAccessRequests, 'recruiter has', 'recruiters have')} asked for access to your video and resume</li>`);
  if (waiting.length > 0) {
    sections.push(weeklySection('Waiting on you', `<ul style="margin:0;padding-left:20px;">${waiting.join('')}</ul>${weeklyButton(`${base}/connections`, 'Review requests')}`));
  }

  const activity = [];
  if (recap.newConnections > 0) activity.push(`<li>${plural(recap.newConnections, 'new connection', 'new connections')} this week</li>`);
  if (recap.views > 0) activity.push(`<li>${plural(recap.views, 'person', 'people')} viewed your profile this week</li>`);
  if (activity.length > 0) {
    sections.push(weeklySection('Your week', `<ul style="margin:0;padding-left:20px;">${activity.join('')}</ul>`));
  }

  if (recap.expiringCerts.length > 0) {
    const lines = recap.expiringCerts.map((c) => {
      const when = c.daysLeft === 0 ? 'expires today' : c.daysLeft === 1 ? 'expires tomorrow' : `expires in ${c.daysLeft} days`;
      return `<li><strong>${weeklyEscape(c.name)}</strong> ${when} (${formatWeeklyDate(c.expiresOn)})</li>`;
    }).join('');
    sections.push(weeklySection('Certifications expiring soon', `<ul style="margin:0;padding-left:20px;">${lines}</ul><p style="margin:8px 0 0;font-size:14px;">Once a certification expires it stops showing as verified to recruiters.</p>`));
  }

  if (recap.todo.length > 0) {
    const lines = recap.todo.map((t) => `<li>${weeklyEscape(t.text)} <a href="${base}${t.path}" style="color:#1B7F4B;">Go</a></li>`).join('');
    sections.push(weeklySection('Worth doing', `<ul style="margin:0;padding-left:20px;">${lines}</ul>`));
  }

  if (recap.whatsNew.length > 0) {
    sections.push(weeklySection('What\'s new on PreCheckd', `<ul style="margin:0;padding-left:20px;">${recap.whatsNew.map((t) => `<li>${weeklyEscape(t)}</li>`).join('')}</ul>`));
  }

  if (recap.tip) {
    sections.push(weeklySection('Stay safe out there', `<p style="margin:0;">${weeklyEscape(recap.tip)}</p>`));
  }

  const subject = recap.unread.total > 0
    ? `You have ${plural(recap.unread.total, 'unread message', 'unread messages')} on PreCheckd`
    : 'Your week on PreCheckd';

  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: candidate.email,
    subject,
    headers: {
      'List-Unsubscribe': `<${unsubUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
    },
    html: weeklyShell(candidate.firstName, '', sections.join(''), unsubUrl, settingsUrl),
  });
}

// Reminder for a new candidate who hasn't finished the guided setup. `stage` is 'd1' | 'd3' | 'd7'.
// Covered by the same unsubscribe link as the weekly emails (weeklyEmailOptOut).
async function sendSetupReminderEmail(candidate, { stage, remaining, total }) {
  const base = process.env.APP_BASE_URL;
  const unsubUrl = unsubscribeUrl(candidate._id.toString());
  const setupUrl = `${base}/candidate/${candidate.slug}/setup`;
  const copy = {
    d1: { subject: 'Finish setting up your PreCheckd profile', intro: 'Thanks for joining PreCheckd. Your profile setup is not finished yet.' },
    d3: { subject: 'Your PreCheckd profile is waiting', intro: 'Your profile still has a few steps left. It only takes a few minutes, and your progress is saved.' },
    d7: { subject: 'Last reminder: finish your PreCheckd profile', intro: 'This is the last reminder we will send about this. Your progress is saved whenever you want to finish.' }
  }[stage];
  const lines = remaining.map((r) => `<li><strong>${weeklyEscape(r.label)}</strong><br><span style="font-size:14px;color:#52666C;">${weeklyEscape(r.blurb)}</span></li>`).join('');
  const body = `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(candidate.firstName))},</p>
    <p style="margin:0 0 6px;">${copy.intro}</p>
    <div style="margin-top:14px;background:#F2FAF5;border:1px solid #BFE8CF;border-radius:10px;padding:14px 16px;">
      <div style="font-weight:700;font-size:17px;">${remaining.length} of ${total} steps left</div>
      <ul style="margin:8px 0 0;padding-left:20px;">${lines}</ul>
      ${weeklyButton(setupUrl, 'Finish setup')}
    </div>`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: candidate.email,
    subject: copy.subject,
    headers: { 'List-Unsubscribe': `<${unsubUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    html: brandShell({
      bodyHtml: body,
      footerHtml: `You get this email because you started a PreCheckd candidate account.<br>
        <a href="${unsubUrl}" style="color:#6B7B80;">Unsubscribe</a> from these reminders and the weekly emails.`
    })
  });
}

// One email, about three days after signup, if a job still has no contact and no answer on the "who can confirm" page.
async function sendJobContactReminderEmail(candidate, { count }) {
  const base = process.env.APP_BASE_URL;
  const unsubUrl = unsubscribeUrl(candidate._id.toString());
  const url = `${base}/candidate/${candidate.slug}/job-contacts`;
  const body = `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(candidate.firstName))},</p>
    <p style="margin:0 0 6px;">Verified jobs stand out to recruiters. ${count === 1 ? 'One of your jobs' : `${count} of your jobs`} still ${count === 1 ? 'has' : 'have'} no contact who can confirm ${count === 1 ? 'it' : 'them'}.</p>
    <p style="margin:0 0 6px;">Tell us a manager, an HR contact or a coworker who can confirm your title and dates. It takes a minute, and you can tell us to hold off contacting any employer.</p>
    ${weeklyButton(url, 'Add who can confirm')}`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: candidate.email,
    subject: 'Get your jobs verified faster',
    headers: { 'List-Unsubscribe': `<${unsubUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    html: brandShell({
      bodyHtml: body,
      footerHtml: `You get this email because you have a PreCheckd candidate account.<br>
        <a href="${unsubUrl}" style="color:#6B7B80;">Unsubscribe</a> from these reminders and the weekly emails.`
    })
  });
}

// A recruiter's direct invite to apply for a job. Goes to the candidate's regular email right away (the message
// itself stays on PreCheckd). Carries the same unsubscribe link as the weekly emails (weeklyEmailOptOut).
async function sendJobInviteEmail(candidate, { recruiterName, company, title, url }) {
  const base = process.env.APP_BASE_URL;
  const unsubUrl = unsubscribeUrl(candidate._id.toString());
  const settingsUrl = `${base}/candidate/${candidate.slug}/edit`;
  const who = recruiterName ? `${weeklyEscape(recruiterName)}${company ? ` at ${weeklyEscape(company)}` : ''}` : 'A recruiter you are connected with';
  const body = `<div style="margin-top:14px;background:#F2FAF5;border:1px solid #BFE8CF;border-radius:10px;padding:14px 16px;">
      <div style="font-weight:700;font-size:17px;">${who} invited you to apply</div>
      <p style="margin:8px 0 0;font-size:15px;">${weeklyEscape(title)}${company ? ` at ${weeklyEscape(company)}` : ''}</p>
      ${weeklyButton(url, 'View the job')}
    </div>
    <p style="margin:14px 0 0;font-size:14px;">Your PreCheckd results already show you meet the requirements. The conversation stays on PreCheckd, where your verified identity protects you.</p>`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: candidate.email,
    subject: `You've been invited to apply: ${title}`.slice(0, 150),
    headers: { 'List-Unsubscribe': `<${unsubUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    html: weeklyShell(candidate.firstName, '', body, unsubUrl, settingsUrl),
  });
}

// Sent once, right after someone deletes their account, to the address they had. Nothing about the person is kept to
// send it; there is no unsubscribe because it is a one-off receipt.
async function sendAccountDeletedEmail(to, firstName) {
  const body = `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(firstName) || 'there')},</p>
    <p style="margin:0 0 14px;">Your PreCheckd account has been deleted, and your membership is cancelled. You will not be charged again.</p>
    <p style="margin:0 0 6px;font-weight:700;">What this means</p>
    <ul style="margin:0 0 14px;padding-left:20px;">
      <li>Your profile, files, videos, messages, skill results, applications and connections were deleted from our systems.</li>
      <li>We asked our verification partner, Stripe, to erase your ID check images.</li>
      <li>Copies in our backups are removed as the backups roll off, within 30 days.</li>
      <li>Stripe keeps its own payment records, as the law requires. Messages you already sent may remain with the people who received them.</li>
    </ul>
    <p style="margin:0 0 14px;">This is the only email you will get from us about it, and we did not keep your address to send you anything else. If you ever come back, you would start fresh.</p>
    <p style="margin:0;">Thank you for giving PreCheckd a try.</p>`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to,
    subject: 'Your PreCheckd account has been deleted',
    html: brandShell({ bodyHtml: body, footerHtml: 'This is a one-time confirmation. You will not receive further emails from PreCheckd.' }),
  });
}

async function sendUnreadMessagesEmail(candidate, { fresh, totalUnread }) {
  const base = process.env.APP_BASE_URL;
  const unsubUrl = unsubscribeUrl(candidate._id.toString());
  const settingsUrl = `${base}/candidate/${candidate.slug}/edit`;

  const body = `<div style="margin-top:14px;background:#F2FAF5;border:1px solid #BFE8CF;border-radius:10px;padding:14px 16px;">
      <div style="font-weight:700;font-size:17px;">${plural(fresh.total, 'new message', 'new messages')} since Monday</div>
      ${senderList(fresh.senders)}
      ${totalUnread > fresh.total ? `<p style="margin:10px 0 0;font-size:14px;">That's ${totalUnread} unread in total.</p>` : ''}
      ${weeklyButton(`${base}/mail`, 'Open your Mail')}
    </div>
    <p style="margin:14px 0 0;font-size:14px;">Conversations stay on PreCheckd, where your verified identity protects you.</p>`;

  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: candidate.email,
    subject: fresh.total === 1 ? 'You have a new message on PreCheckd' : `You have ${fresh.total} new messages on PreCheckd`,
    headers: {
      'List-Unsubscribe': `<${unsubUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
    },
    html: weeklyShell(candidate.firstName, '', body, unsubUrl, settingsUrl),
  });
}

async function sendFraudReportThankYouEmail(toEmail, couponCode) {
  const candidateLandingUrl = `${process.env.APP_BASE_URL}/candidate-landing`;
  const recruiterSearchUrl = `${process.env.APP_BASE_URL}/recruiter-search`;

  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject: 'Thanks for reporting — here\'s what happens next',
    html: `
      <p>Hi,</p>
      <p>Thanks for taking the time to report a suspicious recruiter to PreCheckd. Here's what happens next:</p>
      <ol>
        <li>Your report is logged immediately and checked against every PreCheckd recruiter account.</li>
        <li>If it matches an existing account, that's flagged for review, and depending on the recruiter's verification status, we may reach out to them.</li>
        <li>Our team reviews new reports directly — this isn't fully automated yet, so a real person looks at what you submitted.</li>
      </ol>
      ${couponCode ? `
      <p>As a thank-you, here's a code good for 20% off PreCheckd once our paid features launch:</p>
      <p style="font-size: 1.3em; font-weight: bold; letter-spacing: 0.08em; color: #1F363C;">${couponCode}</p>
      <p>Save this — we'll let you know when it's ready to use.</p>
      ` : ''}
      <p>In the meantime, see how PreCheckd verifies every recruiter before they can reach candidates:</p>
      <p><a href="${candidateLandingUrl}">For Candidates</a> &middot; <a href="${recruiterSearchUrl}">Browse Verified Recruiters</a></p>
    `,
  });
}

// Sent to a recruiter email that was named in a fraud/review report but
// doesn't match any existing PreCheckd account. Not a marketing email and
// never advertised anywhere — the only way anyone gets this is by being
// named in a report. Reuses the same /reset-password/:token page to let
// them set a password and claim the account.
async function sendFraudClaimInviteEmail(toEmail, token) {
  const claimUrl = `${process.env.APP_BASE_URL}/reset-password/${token}`;

  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject: 'A report was filed about this email address on PreCheckd',
    html: `
      <p>Hi,</p>
      <p>PreCheckd is a hiring site that verifies recruiters and candidates. A job seeker filed a report that mentions this email address.</p>
      <p>We haven't reviewed or confirmed the report, and it doesn't say anything about you yet. We're telling you right away so you can see it and respond.</p>
      <p><strong>See the report and reply:</strong><br><a href="${claimUrl}">${claimUrl}</a></p>
      <p>This link expires in 14 days and works once.</p>
      <p><strong>If you're a real recruiter,</strong> the quickest way to put this behind you is to get verified. PreCheckd checks your identity, phone, email and company, and shows candidates a verified badge, so they know who you are before they reply. Setting up an account takes a few minutes, and you can start verifying right after.</p>
      <p>If you got this by mistake, you can ignore it.</p>
      <p>PreCheckd<br>precheckd.com</p>
    `,
  });
}

// Verifies someone actually owns the email they typed into the public
// fraud report form, before that submission is allowed to do anything
// (create a claim account, email a recruiter, etc.). No account, no
// password — just proof of inbox access for this one submission.
async function sendFraudReporterVerificationEmail(toEmail, code) {
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject: 'Your PreCheckd verification code',
    html: `
      <p>Your verification code is: <strong>${code}</strong></p>
      <p>Enter this code to continue your fraud report. It expires in 10 minutes.</p>
    `,
  });
}

// The one email a reporter gets before their report counts: proves they own the address they typed. Nothing
// happens with the report (no notice to the reported address, no checker count, no coupon) until they click.
async function sendFraudReportConfirmEmail(toEmail, confirmUrl) {
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject: 'Confirm your report',
    html: `
      <p>Thanks for reporting a suspicious sender to PreCheckd. One click and it's filed:</p>
      <p><a href="${confirmUrl}" style="display:inline-block;padding:10px 18px;background:#2ECC71;color:#1F363C;border-radius:6px;font-weight:bold;text-decoration:none;">Confirm my report</a></p>
      <p>Once you confirm, our team reviews it and you get a 20% thank-you code. The link works for 7 days.</p>
      <p>If you didn't file a report, ignore this email and nothing will happen.</p>
    `,
  });
}

// Sent to an existing, already-active account (standard or a previously
// claimed account — anything with a password set) when a new report names
// them by exact email match. Deliberately neutral: no description of what
// was reported, no verdict, just "something's on file, go look." At most
// one of these per account per 24 hours (see Recruiter.lastFraudNotifiedAt)
// so several same-day reports don't read as a pile-on.
async function sendFraudReportNoticeEmail(toEmail) {
  const loginUrl = `${process.env.APP_BASE_URL}/login`;

  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject: 'A report was filed about your PreCheckd account',
    html: `
      <p>Hi,</p>
      <p>A candidate submitted feedback on PreCheckd mentioning your account. This hasn't been reviewed or verified by PreCheckd — we're letting you know right away, for transparency, so you're aware and have the chance to respond.</p>
      <p><a href="${loginUrl}">Log in to see it</a></p>
    `,
  });
}

// Sent to an unverified/claim account when a candidate runs their email
// through the public Email Checker widget. Not an accusation — just an FYI
// that someone looked them up, plus a nudge to get verified. At most one
// per account per week (see Recruiter.lastLookupNudgeAt), however many
// lookups happen in that window, so it reads as useful rather than spammy.
async function sendLookupNudgeEmail(toEmail) {
  const loginUrl = `${process.env.APP_BASE_URL}/login`;

  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: toEmail,
    subject: 'Someone looked up your email on PreCheckd',
    html: `
      <p>Hi,</p>
      <p>A candidate recently used PreCheckd's Email Checker tool to look into this email address. This isn't a report or any kind of accusation — candidates use this tool to research recruiters before responding to outreach.</p>
      <p>If you're a legitimate recruiter, getting verified on PreCheckd is the fastest way to show candidates you're trustworthy before they decide whether to engage.</p>
      <p><a href="${loginUrl}">Log in or get verified</a></p>
    `,
  });
}

// The admin login's second factor — sent to Kent directly rather than
// through SMS (which this reuses from the recruiter/candidate phone-
// verification path and depends on the destination number not being on
// AWS's opt-out suppression list, which turned out to be an issue here).
// Email doesn't have that failure mode, so it's the more reliable second
// factor for a single-admin login like this one.
async function sendAdminLoginCodeEmail(code) {
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: 'kent@precheckd.com',
    subject: 'Your PreCheckd admin login code',
    html: `
      <p>Your admin login code is: <strong>${code}</strong></p>
      <p>Enter this on the login page to finish signing in. It expires in 10 minutes.</p>
    `,
  });
}

// Sent to Kent directly (not a recruiter/candidate notice) when an IP hits
// the admin-login rate limit — a burst of wrong passwords/codes against
// the one shared admin secret. Debounced per IP so it's one heads-up per
// hour of continued hammering, not one email per rejected attempt.
// The daily "who joined" email to Kent (services/newMembers.js builds the subject and body).
async function sendStaffDigestEmail({ subject, html }) {
  return sendEmail({ from: 'PreCheckd <noreply@precheckd.com>', to: 'kent@precheckd.com', subject, html });
}

async function sendAdminLoginAlertEmail(ip, attemptCount) {
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: 'kent@precheckd.com',
    subject: 'Repeated failed admin logins on PreCheckd',
    html: `
      <p>An IP address (${ip}) has made ${attemptCount} failed attempts against the internal admin login in the past hour and is now rate-limited.</p>
      <p>No action needed unless this keeps happening — the shared secret and SMS code are both still required either way.</p>
    `,
  });
}

// Recruiter's daily "new applicants" summary. Names only counts and postings, never candidate details.
async function sendApplicantDigestEmail(recruiter, groups) {
  const base = process.env.APP_BASE_URL;
  const total = groups.reduce((n, g) => n + g.count, 0);
  const lines = groups.map((g) => `<li><a href="${base}/recruiter-jobs/${g.jobId}/applicants" style="color:#1B7F4B;font-weight:700;">${weeklyEscape(g.title)}</a> at ${weeklyEscape(g.company)}: ${g.count} new applicant${g.count === 1 ? '' : 's'}</li>`).join('');
  const bodyHtml = `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(recruiter.firstName))},</p>
    <p style="margin:0 0 6px;">${total} new applicant${total === 1 ? '' : 's'} since the last summary. Everyone listed met every requirement.</p>
    <ul style="margin:8px 0 0;padding-left:20px;">${lines}</ul>
    ${weeklyButton(`${base}/recruiter-jobs`, 'Open my job postings')}`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>',
    to: recruiter.email,
    subject: `${total} new applicant${total === 1 ? '' : 's'} on PreCheckd`,
    html: brandShell({ bodyHtml, preheader: `${total} new applicant${total === 1 ? '' : 's'}`, footerHtml: `You get this because you post jobs on PreCheckd. Turn it off with the checkbox on <a href="${base}/recruiter-jobs" style="color:#6B7B80;">My job postings</a>.` }),
  });
}

// The person a recruiter named as hired elsewhere gets one question. Never names the recruiter.
async function sendHireConfirmationEmail({ to, title, company, url }) {
  const bodyHtml = `<p style="margin:0 0 14px;">Hello,</p>
    <p style="margin:0 0 14px;">A recruiter told PreCheckd that someone was hired as <strong>${weeklyEscape(title)}</strong> at <strong>${weeklyEscape(company)}</strong>, and gave this email address. Please tell us if that is you. It takes one click.</p>
    ${weeklyButton(url, 'Answer in one click')}
    <p style="margin:14px 0 0;font-size:13px;color:#6B7B80;">We use your answer only to confirm the hire. We never publish names. The link works for 30 days.</p>`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>', to,
    subject: `Were you hired as ${title}?`,
    html: brandShell({ bodyHtml, preheader: 'One question about a new job', footerHtml: 'If this reached you by mistake, you can ignore it.' }),
  });
}

// A candidate the recruiter reported as hired through PreCheckd is asked to confirm it. With `gift`, the email
// promises the 6 free months (only sent when services/hireGift.js says they qualify).
async function sendHireAckEmail(candidate, { title, company, url, gift }) {
  const body = `<p style="margin:0 0 14px;">Congratulations, ${weeklyEscape(properName(candidate.firstName))}!</p>
    <p style="margin:0 0 14px;">The recruiter at <strong>${weeklyEscape(company)}</strong> reported that you were hired as <strong>${weeklyEscape(title)}</strong>. Please confirm that it is true.</p>
    ${gift ? `<p style="margin:0 0 6px;">When you confirm, we give you <strong>6 months of PreCheckd free</strong>, so you can keep improving your skills and keep an eye on what is out there. Nothing is charged, and it ends by itself unless you choose to keep your membership.</p>` : ''}
    ${weeklyButton(url, 'Yes, I got the job')}
    <p style="margin:14px 0 0;font-size:13px;color:#6B7B80;">If this is not right, the same link lets you say so. The link works for 60 days.</p>`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>', to: candidate.email,
    subject: gift ? 'Confirm your new job and get 6 months free' : 'Please confirm your new job',
    html: brandShell({ bodyHtml: body, preheader: 'Congratulations on the new job', footerHtml: 'You get this email because a recruiter reported a hire on PreCheckd.' })
  });
}

// The free months are ending (14 and 3 days before). Nothing is charged unless they choose to keep their membership.
async function sendHireGiftReminderEmail(candidate, { endsAt, daysLeft }) {
  const base = process.env.APP_BASE_URL;
  const plans = require('./billingPlans').PLANS;
  const price = (c) => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: c % 100 ? 2 : 0 });
  const date = new Date(endsAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
  const url = `${base}/candidate-billing`;
  const body = `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(candidate.firstName))},</p>
    <p style="margin:0 0 14px;">Your 6 free months on PreCheckd end on <strong>${date}</strong>${daysLeft <= 3 ? ' (just a few days from now)' : ''}.</p>
    <p style="margin:0 0 6px;"><strong>You do not need to do anything.</strong> Nothing will be charged, and your membership ends on that date. Your profile and skill levels are kept for you to see, and you can rejoin any time.</p>
    <p style="margin:0 0 6px;">If you want to keep going, tap below. Your card is charged only after ${date}: ${price(plans.candidate_monthly.cents)} a month or ${price(plans.candidate_annual.cents)} a year, the plan you already have.</p>
    ${weeklyButton(url, 'Keep my membership')}`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>', to: candidate.email,
    subject: daysLeft <= 3 ? 'Your free months end in a few days' : `Your free months end on ${date}`,
    html: brandShell({ bodyHtml: body, footerHtml: 'You get this email because you have a PreCheckd membership. Nothing is charged unless you choose to keep it.' })
  });
}

// The free first year is about to end. Nothing is charged unless they add a card; with no card the membership just ends.

// Staff added free time to a candidate's membership (services/memberExtension.js).
async function sendMembershipExtendedEmail(candidate, { months, endsAt }) {
  const date = new Date(endsAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
  const url = `${process.env.APP_BASE_URL}/candidate-billing`;
  const body = `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(candidate.firstName))},</p>
    <p style="margin:0 0 14px;">Good news: we added ${months} month${months === 1 ? '' : 's'} to your PreCheckd membership. It now runs free until <strong>${date}</strong>.</p>
    <p style="margin:0 0 6px;">You do not need to do anything.</p>
    ${weeklyButton(url, 'See my membership')}`;
  return sendEmail({
    from: 'Kent at PreCheckd <noreply@precheckd.com>', replyTo: THIRD_PARTY_REPLY_TO(), to: candidate.email,
    subject: 'We added time to your PreCheckd membership',
    html: brandShell({ bodyHtml: body, footerHtml: 'You get this email because you have a PreCheckd membership.' })
  });
}

async function sendFreeYearReminderEmail(candidate, { endsAt, daysLeft }) {
  const base = process.env.APP_BASE_URL;
  const plans = require('./billingPlans').PLANS;
  const price = (c) => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: c % 100 ? 2 : 0 });
  const date = new Date(endsAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
  const url = `${base}/candidate-billing`;
  const body = `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(candidate.firstName))},</p>
    <p style="margin:0 0 14px;">Your free year on PreCheckd ends on <strong>${date}</strong>${daysLeft <= 7 ? ' (just a few days from now)' : ''}.</p>
    <p style="margin:0 0 6px;"><strong>You do not need to do anything.</strong> Nothing will be charged. If you do not add a card, your membership simply ends on that date.</p>
    <p style="margin:0 0 6px;">If you want to keep going, add a card from your membership page. It is charged only after ${date}: ${price(plans.candidate_monthly.cents)} a month or ${price(plans.candidate_annual.cents)} a year.</p>
    ${weeklyButton(url, 'Keep my membership')}`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>', to: candidate.email,
    subject: daysLeft <= 7 ? 'Your free year ends in a few days' : `Your free year ends on ${date}`,
    html: brandShell({ bodyHtml: body, footerHtml: 'You get this email because you have a PreCheckd membership. Nothing is charged unless you choose to keep it.' })
  });
}

// Reminder to record how a job ended. kind 'upcoming' (applications close soon) or 'overdue' (account paused).
async function sendOutcomeReminderEmail(recruiter, posting, { kind, daysLeft }) {
  const base = process.env.APP_BASE_URL;
  const url = `${base}/recruiter-jobs/${posting._id}/outcome`;
  const overdue = kind === 'overdue';
  const bodyHtml = `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(recruiter.firstName))},</p>
    <p style="margin:0 0 14px;">${overdue
      ? `Applications for <strong>${weeklyEscape(posting.title)}</strong> have closed. Your account stays paused until you tell us how the job ended. It takes under a minute.`
      : `Applications for <strong>${weeklyEscape(posting.title)}</strong> close in ${daysLeft} day${daysLeft === 1 ? '' : 's'}. When they close you will be asked how the job ended: hired, not filled or cancelled. You can answer early to finish sooner.`}</p>
    ${weeklyButton(url, overdue ? 'Record the outcome' : 'Open the job')}`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>', to: recruiter.email,
    subject: overdue ? `Action needed: how did ${posting.title} end?` : `${posting.title} closes in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`,
    html: brandShell({ bodyHtml, preheader: overdue ? 'Your account is paused' : 'Closing soon', footerHtml: 'You get this because you posted a job on PreCheckd.' }),
  });
}

// The check-in, 10 days before a posting's close date: a plain note from the founder, a real snapshot of the posting,
// and one-click ways to extend or record how it ended. Replies go to Kent.
async function sendCheckInEmail(recruiter, posting, { daysLeft, snapshot, extended }) {
  const base = process.env.APP_BASE_URL;
  const extendUrl = `${base}/recruiter-jobs/${posting._id}/extend`;
  const outcomeUrl = `${base}/recruiter-jobs/${posting._id}/outcome`;
  const closes = new Date(posting.closeDate).toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric' });
  const s = snapshot || {};
  const quiet = !s.totalApplicants;
  const facts = quiet
    ? '<p style="margin:0 0 14px;">No one has applied yet. If you would like help getting this in front of the right people, just reply to this email.</p>'
    : `<p style="margin:0 0 14px;"><strong>${s.totalApplicants}</strong> applicant${s.totalApplicants === 1 ? '' : 's'} so far, <strong>${s.active || 0}</strong> still in the process, <strong>${s.testsSince || 0}</strong> test${s.testsSince === 1 ? '' : 's'} taken, <strong>${s.finalistsSince || 0}</strong> finalist invite${s.finalistsSince === 1 ? '' : 's'} sent${extended ? ' since your last extension' : ''}.</p>`;
  const bodyHtml = `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(recruiter.firstName))},</p>
    <p style="margin:0 0 14px;">Kent here from PreCheckd. <strong>${weeklyEscape(posting.title)}</strong> closes on ${weeklyEscape(closes)}, ${daysLeft} day${daysLeft === 1 ? '' : 's'} from now. How is the search going, and what can we do to help?</p>
    ${facts}
    <p style="margin:0 0 14px;">If you need more time, you can ask for an extension and tell us why. If the job is filled, you can record that now.</p>
    ${weeklyButton(extendUrl, 'I need more time')}
    <p style="margin:14px 0 14px;"><a href="${outcomeUrl}" style="color:#2ECC71;">It is filled or finished: record the outcome</a></p>
    <p style="margin:0;color:#6B7B80;font-size:13px;">Just reply to this email if there is anything we can do. It comes straight to me.</p>`;
  return sendEmail({
    from: 'Kent at PreCheckd <noreply@precheckd.com>', replyTo: process.env.CHECKIN_REPLY_TO || 'kent@precheckd.com', to: recruiter.email,
    subject: `How is ${posting.title} going?`,
    html: brandShell({ bodyHtml, preheader: `${posting.title} closes in ${daysLeft} days`, footerHtml: 'You get this because you posted a job on PreCheckd.' }),
  });
}

// Staff decided on an extension request. approved: the new close date. Otherwise the plain reason.
async function sendExtensionDecisionEmail(recruiter, posting, { approved, text }) {
  const base = process.env.APP_BASE_URL;
  const url = `${base}/recruiter-jobs/${posting._id}`;
  const day = (d) => new Date(d).toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  const bodyHtml = `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(recruiter.firstName))},</p>
    <p style="margin:0 0 14px;">${approved
      ? `Your extension for <strong>${weeklyEscape(posting.title)}</strong> was approved. Applications now close ${weeklyEscape(day(posting.closeDate))}.`
      : `We could not extend <strong>${weeklyEscape(posting.title)}</strong>. ${weeklyEscape(text || '')} It closes on ${weeklyEscape(day(posting.closeDate))}, and you will be asked how it ended.`}</p>
    ${weeklyButton(url, 'Open the job')}
    ${approved ? '' : '<p style="margin:14px 0 0;color:#6B7B80;font-size:13px;">If you think we got this wrong, reply to this email.</p>'}`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>', replyTo: process.env.CHECKIN_REPLY_TO || 'kent@precheckd.com', to: recruiter.email,
    subject: approved ? `Extended: ${posting.title}` : `Not extended: ${posting.title}`,
    html: brandShell({ bodyHtml, preheader: approved ? 'Your extension was approved' : 'About your extension request', footerHtml: 'You get this because you posted a job on PreCheckd.' }),
  });
}

// Craigslist-style confirmation when a recruiter posts a job: the keepsake email with the
// way back in to change or close the posting.
async function sendJobPostedEmail(recruiter, posting, { publicUrl }) {
  const base = process.env.APP_BASE_URL;
  const manageUrl = `${base}/recruiter-jobs/${posting._id}`;
  const day = (d) => new Date(d).toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'long', day: 'numeric', year: 'numeric' });
  const bodyHtml = `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(recruiter.firstName))},</p>
    <p style="margin:0 0 14px;">Your job is live on PreCheckd.</p>
    <p style="margin:0 0 14px;"><strong>${weeklyEscape(posting.title)}</strong>${posting.hiringCompany ? ` at ${weeklyEscape(posting.hiringCompany)}` : ''}<br>
    Applications close: ${weeklyEscape(day(posting.closeDate))}<br>
    In-seat start: ${weeklyEscape(day(posting.startDate))}</p>
    ${weeklyButton(manageUrl, 'Manage or edit this job')}
    <p style="margin:14px 0 14px;">Keep this email. The button takes you back in to see applicants, change the posting or close it (you will be asked to log in first). Share the posting: <a href="${publicUrl}" style="color:#2ECC71;">${weeklyEscape(publicUrl)}</a></p>
    <p style="margin:0;color:#6B7B80;font-size:13px;">When applications close you will be asked how the job ended: hired, not filled or cancelled. We email you 3 days and 1 day before.</p>`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>', to: recruiter.email,
    subject: `Your job is live: ${posting.title}`,
    html: brandShell({ bodyHtml, preheader: 'Keep this email to manage your posting', footerHtml: 'You get this because you posted a job on PreCheckd.' }),
  });
}

// Tells a recruiter PreCheckd shared their job on its LinkedIn (they opted in on the posting form).
async function sendJobSharedEmail(recruiter, posting, { publicUrl }) {
  const bodyHtml = `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(recruiter.firstName))},</p>
    <p style="margin:0 0 14px;">PreCheckd just shared your job on our LinkedIn: <strong>${weeklyEscape(posting.title)}</strong>${posting.hiringCompany ? ` at ${weeklyEscape(posting.hiringCompany)}` : ''}.</p>
    ${weeklyButton(publicUrl, 'See the posting')}
    <p style="margin:14px 0 0;color:#6B7B80;font-size:13px;">You get this because you ticked the box to let us share it. You can untick it any time by editing the posting, which stops any future sharing.</p>`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>', to: recruiter.email,
    subject: `We shared your job on LinkedIn: ${posting.title}`,
    html: brandShell({ bodyHtml, preheader: 'Your posting is on our LinkedIn', footerHtml: 'You get this because you posted a job on PreCheckd.' }),
  });
}

const jobDay = (d) => new Date(d).toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'long', day: 'numeric', year: 'numeric' });
const jobHead = (posting) => `<strong>${weeklyEscape(posting.title)}</strong>${posting.hiringCompany ? ` at ${weeklyEscape(posting.hiringCompany)}` : ''}`;

// Record-keeping copy of an edit: what changed and who was affected. Never names candidates.
async function sendJobEditedEmail(recruiter, posting, { parts, withdrawn = 0, notified = 0 }) {
  const manageUrl = `${process.env.APP_BASE_URL}/recruiter-jobs/${posting._id}`;
  const bodyHtml = `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(recruiter.firstName))},</p>
    <p style="margin:0 0 14px;">You changed ${jobHead(posting)} on ${weeklyEscape(jobDay(new Date()))}.</p>
    <p style="margin:0 0 14px;">What changed: <strong>${weeklyEscape((parts || []).join(', ') || 'details')}</strong><br>
    Applications close: ${weeklyEscape(jobDay(posting.closeDate))}<br>
    In-seat start: ${weeklyEscape(jobDay(posting.startDate))}</p>
    <p style="margin:0 0 14px;">Applicants: ${notified} told about the update${withdrawn ? `, ${withdrawn} withdrawn because they no longer meet a changed requirement` : ''}.</p>
    ${weeklyButton(manageUrl, 'Open the job')}
    <p style="margin:14px 0 0;color:#6B7B80;font-size:13px;">Keep this email for your records. If you did not make this change, contact support right away.</p>`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>', to: recruiter.email,
    subject: `Job updated: ${posting.title}`,
    html: brandShell({ bodyHtml, preheader: 'A record of your change', footerHtml: 'You get this because you edited a job on PreCheckd.' }),
  });
}

// Record-keeping copy of how a job ended.
async function sendJobClosedEmail(recruiter, posting, { outcomeLabel, reasonLabel, reasonNote, applicants = 0, hired = 0, closedOut = 0 }) {
  const manageUrl = `${process.env.APP_BASE_URL}/recruiter-jobs/${posting._id}`;
  const bodyHtml = `<p style="margin:0 0 14px;">Hi ${weeklyEscape(properName(recruiter.firstName))},</p>
    <p style="margin:0 0 14px;">You closed ${jobHead(posting)} on ${weeklyEscape(jobDay(new Date()))}.</p>
    <p style="margin:0 0 14px;">Outcome: <strong>${weeklyEscape(outcomeLabel || '')}</strong>${reasonLabel ? `<br>Reason: ${weeklyEscape(reasonLabel)}${reasonNote ? ` (${weeklyEscape(reasonNote)})` : ''}` : ''}<br>
    Posted: ${weeklyEscape(jobDay(posting.createdAt || new Date()))}<br>
    Applicants: ${applicants}${hired ? `, hired through PreCheckd: ${hired}` : ''}${closedOut ? `, told the position closed: ${closedOut}` : ''}</p>
    ${weeklyButton(manageUrl, 'View the job')}
    <p style="margin:14px 0 0;color:#6B7B80;font-size:13px;">Keep this email for your records.</p>`;
  return sendEmail({
    from: 'PreCheckd <noreply@precheckd.com>', to: recruiter.email,
    subject: `Job closed: ${posting.title}`,
    html: brandShell({ bodyHtml, preheader: 'A record of how the job ended', footerHtml: 'You get this because you closed a job on PreCheckd.' }),
  });
}

module.exports = {
  niceName,
  htmlToText,
  viaSender,
  brandedHtml,
  sendReferenceRequestEmail,
  sendProfileInviteEmail,
  sendJobEditedEmail,
  sendJobClosedEmail,
  sendJobPostedEmail,
  sendJobSharedEmail,
  sendVerificationEmail,
  sendFraudClaimInviteEmail,
  sendFraudReportNoticeEmail,
  sendFraudReporterVerificationEmail,
  sendFraudReportConfirmEmail,
  generateVerificationToken,
  sendPasswordResetEmail,
  sendCandidateVerificationLink,
  sendConnectionAcceptedEmail,
  sendConnectionDeclinedEmail,
  sendRecruiterConnectionAcceptedEmail,
  sendRecruiterConnectionDeclinedEmail,
  sendNewMessageEmail,
  sendMessageDigestEmail,
  sendCertExpiryReminderEmail,
  sendSkillNoticeEmail,
  sendBillingNoticeEmail,
  sendStaffAlertEmail,
  sendVerificationNoticeEmail,
  sendEmployerVerificationEmail,
  sendWeeklyRecapEmail,
  weeklyJobsSection,
  sendApplicantDigestEmail,
  sendHireConfirmationEmail,
  sendHireAckEmail,
  sendHireGiftReminderEmail,
  sendFreeYearReminderEmail,
  sendMembershipExtendedEmail,
  sendOutcomeReminderEmail,
  sendCheckInEmail,
  sendExtensionDecisionEmail,
  sendUnreadMessagesEmail,
  sendJobInviteEmail,
  sendAccountDeletedEmail,
  sendSetupReminderEmail,
  sendJobContactReminderEmail,
  sendFraudReportThankYouEmail,
  sendLookupNudgeEmail,
  sendAdminLoginAlertEmail,
  sendStaffDigestEmail,
  sendAdminLoginCodeEmail,
  generateSixDigitCode
};