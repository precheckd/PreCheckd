// The congratulations gift: when a hire made through PreCheckd is confirmed by both sides, the candidate gets
// 6 months of membership free (Kent, Dec 5). The rules:
//   - the recruiter is verified (email, phone, ID, active, not suspended, paid up) and reported the hire (the outcome form);
//   - the candidate is verified, a paying member, and answers "yes" from the emailed link (or the bell);
//   - one gift per candidate, ever.
// How it works in Stripe: the subscription gets trial_end = the end of the gift and cancel_at an hour before it, so no
// invoice is ever made and the membership ends by itself. "Keep my membership" clears cancel_at and the card is charged
// when the gift ends. Reminders go out 14 and 3 days before the end. Every function takes its dependencies as options
// so the rules can be tested without Stripe or a database.
const crypto = require('crypto');
const Candidate = require('../models/Candidate');
const Recruiter = require('../models/Recruiter');
const JobPosting = require('../models/JobPosting');
const membership = require('./membership');
const billingConfig = require('../config/billing');
const sync = require('./billingSync');
const { notify } = require('./notifications');

const DAY = 86400000;
const GIFT_MONTHS = 6;
const ACK_DAYS = 60;
const REMIND_AT_DAYS = [14, 3];
const TZ = 'America/New_York';
const SEND_HOURS = { start: 9, end: 20 };

const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const baseUrl = () => (process.env.APP_BASE_URL || 'https://precheckd.com').replace(/\/$/, '');
const unix = (d) => Math.floor(new Date(d).getTime() / 1000);
const easternHour = (now) => Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: TZ }).format(now)) % 24;
const lower = (s) => String(s || '').trim().toLowerCase();

function addMonths(date, n) { const d = new Date(date); d.setUTCMonth(d.getUTCMonth() + n); return d; }

function recruiterVerified(r, now) {
  return Boolean(r && r.isActive !== false && !r.isSuspended && r.isPhoneVerified && r.isIdentityVerified && r.emailVerifiedAt && r.facialRecognitionVerifiedAt && membership.isMember(r, now));
}
function candidateVerified(c) { return Boolean(c && c.isIdentityVerified && c.isPhoneVerified && c.emailVerifiedAt); }

// { ok: true } or { ok: false, reason }. Pure.
function eligibility({ candidate, recruiter, now = new Date() }) {
  if (!billingConfig.enabled()) return { ok: false, reason: 'billing_off' };
  if (!recruiterVerified(recruiter, now)) return { ok: false, reason: 'recruiter_not_verified' };
  if (!candidateVerified(candidate)) return { ok: false, reason: 'candidate_not_verified' };
  if (lower(candidate.email) && lower(candidate.email) === lower(recruiter.email)) return { ok: false, reason: 'same_person' };
  const g = candidate.billing && candidate.billing.hireGift;
  if (g && g.status) return { ok: false, reason: 'already_gifted' };
  const b = candidate.billing || {};
  if (b.status !== 'active' || !b.subscriptionId) return { ok: false, reason: 'no_subscription' };
  return { ok: true };
}

// The gift runs from the end of whatever they have already paid for, so nothing they paid is lost.
function giftDates(billing, now = new Date()) {
  const paidTo = billing && billing.currentPeriodEnd ? new Date(billing.currentPeriodEnd) : null;
  const start = paidTo && paidTo.getTime() > now.getTime() ? paidTo : new Date(now);
  const endsAt = addMonths(start, GIFT_MONTHS);
  return { endsAt, cancelAt: new Date(endsAt.getTime() - 60 * 60000) };
}

function stripeParams(dates) {
  return { trial_end: unix(dates.endsAt), cancel_at: unix(dates.cancelAt), proration_behavior: 'none' };
}

// ---- Step 1: the recruiter reports a hire through PreCheckd -> ask the candidate to acknowledge ------------------

// hires on the posting without a token get one; `candidateByApplication` maps application id -> candidate id.
async function requestAcknowledgements(posting, candidateByApplication, { now = new Date(), sendEmail } = {}) {
  const send = sendEmail || require('./emailService').sendHireAckEmail;
  const todo = [];
  for (const hire of posting.outcome.hires) {
    if (hire.source !== 'precheckd' || hire.ackTokenHash) continue;
    const candidateId = candidateByApplication.get(String(hire.applicationId));
    if (!candidateId) continue;
    const raw = crypto.randomBytes(24).toString('hex');
    hire.candidateId = candidateId; hire.ackTokenHash = hash(raw); hire.ackSentAt = now;
    todo.push({ raw, candidateId });
  }
  if (!todo.length) return 0;
  await posting.save();
  const recruiter = await Recruiter.findById(posting.recruiterId);
  let sent = 0;
  for (const t of todo) {
    try {
      const candidate = await Candidate.findById(t.candidateId);
      if (!candidate) continue;
      const gift = eligibility({ candidate, recruiter, now }).ok;
      const url = `${baseUrl()}/hire-ack/${t.raw}`;
      await notify('candidate', candidate._id, 'hire_ack', (gift ? 'Confirm your new job to get 6 months free' : 'Please confirm your new job').slice(0, 200), `/hire-ack/${t.raw}`);
      if (candidate.email && candidate.emailVerifiedAt) await send(candidate, { title: posting.title, company: posting.hiringCompany, url, gift });
      sent += 1;
    } catch (e) { console.error('Failed to ask a hired candidate to acknowledge:', e.message); }
  }
  return sent;
}

// ---- Step 2: the candidate answers ------------------------------------------------------------------------------

async function findHire(token) {
  const th = hash(token);
  const posting = (await JobPosting.find({ 'outcome.hires.ackTokenHash': th }))[0];
  if (!posting) return {};
  const hire = posting.outcome.hires.find((h) => h.ackTokenHash === th);
  return hire ? { posting, hire } : {};
}

// answer: 'yes' | 'no' | null (just looking: tells the page what to show).
async function answer(token, ans, { now = new Date(), stripe, alert } = {}) {
  const { posting, hire } = await findHire(token);
  if (!posting) return { found: false };
  const info = { found: true, title: posting.title, company: posting.hiringCompany, applicationId: String(hire.applicationId) };
  if (hire.candidateAnswer) return { ...info, already: true, status: hire.candidateAnswer, gift: hire.giftStatus };
  if (now.getTime() - new Date(hire.ackSentAt).getTime() > ACK_DAYS * DAY) return { ...info, status: 'expired' };
  const candidate = await Candidate.findById(hire.candidateId);
  const recruiter = await Recruiter.findById(posting.recruiterId);
  if (ans !== 'yes' && ans !== 'no') {
    const e = candidate ? eligibility({ candidate, recruiter, now }) : { ok: false };
    return { ...info, needsAnswer: true, giftOffered: e.ok };
  }
  hire.candidateAnswer = ans; hire.candidateAnsweredAt = now;
  if (ans === 'no') {
    hire.giftStatus = 'not_hired';
    posting.reviewFlag = 'hire_denied'; posting.reviewClearedAt = null;
    await posting.save();
    const tell = alert || require('./emailService').sendStaffAlertEmail;
    try {
      await tell({ subject: 'A reported hire was denied', headline: 'A named hire says they were not hired',
        paragraphs: [`Posting ${posting._id} (${posting.title} at ${posting.hiringCompany}): the candidate reported as hired through PreCheckd says they were not hired.`] });
    } catch (e) { console.error('Staff alert failed:', e.message); }
    return { ...info, status: 'no' };
  }
  let result = { granted: false, reason: 'candidate_missing' };
  if (candidate) {
    const e = eligibility({ candidate, recruiter, now });
    result = e.ok ? await grant({ candidate, posting, stripe, now, alert }) : { granted: false, reason: e.reason };
  }
  hire.giftStatus = result.granted ? 'granted' : result.reason;
  await posting.save();
  if (result.reason === 'stripe_error') {
    const tell = alert || require('./emailService').sendStaffAlertEmail;
    try { await tell({ subject: 'Hire gift failed', headline: 'A confirmed hire did not get the free months', paragraphs: [`Candidate ${hire.candidateId} confirmed a hire for ${posting.title}, but Stripe would not apply the gift. Apply it by hand in Stripe or fix the cause, then tell them.`] }); }
    catch (e) { console.error('Staff alert failed:', e.message); }
  }
  return { ...info, status: 'yes', gift: hire.giftStatus, endsAt: result.endsAt || null };
}

// ---- Step 3: give the six months --------------------------------------------------------------------------------

async function grant({ candidate, posting, stripe, now = new Date(), alert }) {
  const client = stripe || require('../config/stripe');
  const dates = giftDates(candidate.billing, now);
  // Claim first: only one gift per candidate, even if two confirmations arrive at once.
  const claim = await Candidate.updateOne(
    { _id: candidate._id, 'billing.hireGift.status': null },
    { $set: { 'billing.hireGift': { jobId: posting._id, status: 'active', grantedAt: now, endsAt: dates.endsAt } } });
  if (!claim.modifiedCount) return { granted: false, reason: 'already_gifted' };
  let sub;
  try {
    sub = await client.subscriptions.update(candidate.billing.subscriptionId, stripeParams(dates));
  } catch (e) {
    console.error('Could not start the hire gift in Stripe:', e.message);
    await Candidate.updateOne({ _id: candidate._id }, { $set: { 'billing.hireGift': { status: null } } }).catch(() => {});
    return { granted: false, reason: 'stripe_error' };
  }
  try {
    const fresh = await Candidate.findById(candidate._id);
    if (fresh) { sync.applySubscription(fresh.billing, sub, now); await fresh.save(); }
  } catch (e) { console.error('Could not sync the gift subscription (the webhook will):', e.message); }
  const tell = alert || require('./emailService').sendStaffAlertEmail;
  try {
    await tell({ subject: 'Hire gift given', headline: '6 free months given for a confirmed hire',
      paragraphs: [`Candidate ${candidate._id} (${candidate.email}) confirmed a hire for ${posting.title} at ${posting.hiringCompany}. Free until ${dates.endsAt.toISOString().slice(0, 10)}.`] });
  } catch (e) { console.error('Staff alert failed:', e.message); }
  return { granted: true, endsAt: dates.endsAt };
}

// "Keep my membership": undo the cancel date. The trial still runs to the end, then the card is charged as normal.
async function keep({ candidate, stripe, now = new Date() }) {
  const g = candidate.billing && candidate.billing.hireGift;
  if (!g || g.status !== 'active') { const e = new Error('No gift to keep.'); e.code = 'no_gift'; throw e; }
  const client = stripe || require('../config/stripe');
  await client.subscriptions.update(candidate.billing.subscriptionId, { cancel_at: '' });
  await Candidate.updateOne({ _id: candidate._id, 'billing.hireGift.status': 'active' }, { $set: { 'billing.hireGift.status': 'kept', 'billing.hireGift.keptAt': now } });
  return { kept: true };
}

// ---- Reminders (hourly job) ---------------------------------------------------------------------------------------

// Which reminder is due (14 or 3 days before the end), or null. Pure.
function reminderDue(gift, now = new Date()) {
  if (!gift || gift.status !== 'active' || !gift.endsAt) return null;
  const left = (new Date(gift.endsAt).getTime() - now.getTime()) / DAY;
  if (left <= 0) return null;
  if (left <= REMIND_AT_DAYS[1] && !gift.remind3At) return 3;
  if (left <= REMIND_AT_DAYS[0] && left > REMIND_AT_DAYS[1] && !gift.remind14At) return 14;
  return null;
}

async function runGiftReminders({ now = new Date(), sendEmail } = {}) {
  const send = sendEmail || require('./emailService').sendHireGiftReminderEmail;
  const list = await Candidate.find({ 'billing.hireGift.status': 'active' });
  let sent = 0; let ended = 0;
  for (const c of list) {
    try {
      const g = c.billing.hireGift;
      if (g.endsAt && new Date(g.endsAt).getTime() <= now.getTime()) {
        const r = await Candidate.updateOne({ _id: c._id, 'billing.hireGift.status': 'active' }, { $set: { 'billing.hireGift.status': 'ended', 'billing.hireGift.endedAt': now } });
        if (r.modifiedCount) ended += 1;
        continue;
      }
      const due = reminderDue(g, now);
      const hour = easternHour(now);
      if (!due || !c.email || !c.emailVerifiedAt || c.weeklyEmailOptOut || hour < SEND_HOURS.start || hour >= SEND_HOURS.end) continue;
      const field = due === 3 ? 'billing.hireGift.remind3At' : 'billing.hireGift.remind14At';
      const claimed = await Candidate.updateOne({ _id: c._id, 'billing.hireGift.status': 'active', [field]: null }, { $set: { [field]: now } });
      if (!claimed.modifiedCount) continue;
      try { await send(c, { endsAt: g.endsAt, daysLeft: due }); sent += 1; }
      catch (e) { console.error('Failed to send the gift reminder:', e.message); await Candidate.updateOne({ _id: c._id }, { $set: { [field]: null } }).catch(() => {}); }
    } catch (e) { console.error('Gift reminder failed for a candidate:', e.message); }
  }
  return { sent, ended };
}

async function lookup(token) { return findHire(token); }

module.exports = { lookup, GIFT_MONTHS, eligibility, giftDates, stripeParams, requestAcknowledgements, answer, grant, keep, reminderDue, runGiftReminders, recruiterVerified, candidateVerified, hash };
