// The free first year for the first 1,000 candidates (Kent, Dec 13). It is a 365-day Stripe trial started with no card
// (see candidateBilling.startCheckout). If the candidate has not added a card when it ends, Stripe cancels the
// subscription and the membership simply ends, nothing charged. Two reminders go out, 30 and 7 days before the end, so
// nobody loses their membership by surprise; someone who has already added a card is not emailed.
// Every function takes its dependencies as options so the rules can be tested without Stripe or a database.
const Candidate = require('../models/Candidate');

const DAY = 86400000;
const REMIND_AT_DAYS = [30, 7];
const TZ = 'America/New_York';
const SEND_HOURS = { start: 9, end: 20 };

const easternHour = (now) => Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: TZ }).format(now)) % 24;

// Is the free year running right now? Pure.
function isRunning(billing, now = new Date()) {
  const fy = billing && billing.candidateFreeYear;
  return Boolean(fy && fy.startedAt && fy.endsAt && new Date(fy.endsAt).getTime() > new Date(now).getTime());
}

// Which reminder is due (30 or 7 days before the end), or null. Pure.
function reminderDue(fy, now = new Date()) {
  if (!fy || !fy.startedAt || !fy.endsAt) return null;
  const left = (new Date(fy.endsAt).getTime() - new Date(now).getTime()) / DAY;
  if (left <= 0) return null;
  if (left <= REMIND_AT_DAYS[1] && !fy.remind7At) return 7;
  if (left <= REMIND_AT_DAYS[0] && left > REMIND_AT_DAYS[1] && !fy.remind30At) return 30;
  return null;
}

// Does Stripe hold a card for this customer? Default check; tests pass their own.
async function stripeHasCard(customerId, stripe) {
  const client = stripe || require('../config/stripe');
  const list = await client.customers.listPaymentMethods(customerId, { limit: 1 });
  return Boolean(list && list.data && list.data.length);
}

// Hourly job. Returns { sent, skippedHasCard }.
async function runFreeYearReminders({ now = new Date(), sendEmail, hasCard = stripeHasCard, stripe } = {}) {
  const send = sendEmail || require('./emailService').sendFreeYearReminderEmail;
  const hour = easternHour(new Date(now));
  let sent = 0; let skippedHasCard = 0;
  // Only people whose year ends within 30 days can be due, so the list stays small.
  const horizon = new Date(new Date(now).getTime() + (REMIND_AT_DAYS[0] + 1) * DAY);
  const list = await Candidate.find({ 'billing.candidateFreeYear.endsAt': { $gt: new Date(now), $lte: horizon } });
  for (const c of list) {
    try {
      const fy = c.billing.candidateFreeYear;
      const due = reminderDue(fy, now);
      if (!due || !c.email || !c.emailVerifiedAt || c.weeklyEmailOptOut || hour < SEND_HOURS.start || hour >= SEND_HOURS.end) continue;
      // Someone who has already added a card keeps their membership on their own; stop asking.
      if (c.billing.customerId && await hasCard(c.billing.customerId, stripe)) {
        await Candidate.updateOne({ _id: c._id }, { $set: { 'billing.candidateFreeYear.remind30At': fy.remind30At || now, 'billing.candidateFreeYear.remind7At': now } });
        skippedHasCard += 1;
        continue;
      }
      const field = due === 7 ? 'billing.candidateFreeYear.remind7At' : 'billing.candidateFreeYear.remind30At';
      const claimed = await Candidate.updateOne({ _id: c._id, [field]: null }, { $set: { [field]: now } });
      if (!claimed.modifiedCount) continue;
      try { await send(c, { endsAt: fy.endsAt, daysLeft: due }); sent += 1; }
      catch (e) { console.error('Failed to send the free-year reminder:', e.message); await Candidate.updateOne({ _id: c._id }, { $set: { [field]: null } }).catch(() => {}); }
    } catch (e) { console.error('Free-year reminder failed for a candidate:', e.message); }
  }
  return { sent, skippedHasCard };
}

module.exports = { REMIND_AT_DAYS, isRunning, reminderDue, runFreeYearReminders, stripeHasCard };
