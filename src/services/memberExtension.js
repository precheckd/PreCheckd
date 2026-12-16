// Staff adds free time to a candidate's membership (Kent, Dec 15): beta testers, customer service, people who help him out.
// Works for a candidate in the free year or a paying member with an active subscription. It moves the Stripe trial end
// (the same move the hire gift makes), records it on the candidate and as a staff note, and can email the person.
// A lapsed or cancelled member is NOT handled here (no live subscription to move): use the Stripe dashboard for those.
// Every function takes its dependencies as options so the rules can be tested without Stripe or a database.
const Candidate = require('../models/Candidate');
const billingConfig = require('../config/billing');
const sync = require('./billingSync');
const candidateFreeYear = require('./candidateFreeYear');

const MONTH_CHOICES = [1, 3, 6, 12];
const MAX_REASON = 300;
const MAX_AHEAD_DAYS = 720; // Stripe does not allow a trial end more than two years out
const DAY = 86400000;
const unix = (d) => Math.floor(new Date(d).getTime() / 1000);

function addMonths(date, n) { const d = new Date(date); d.setUTCMonth(d.getUTCMonth() + n); return d; }
const fail = (code, msg) => { const e = new Error(msg || code); e.code = code; return e; };

const REASONS = {
  billing_off: 'Billing is switched off, so there is no subscription to extend.',
  no_subscription: 'This person has no active membership to extend. For a lapsed member, add a subscription with a free trial in the Stripe dashboard.',
  cancelling: 'They have already cancelled, so the membership ends on its date. Reactivate in Stripe first.',
  hire_gift_active: 'They have free time from a hire gift running. Extend after it ends.',
  no_end_date: 'No end date on file for this membership.',
  too_far: 'That would put the end date more than two years out, which Stripe does not allow.',
  months: 'Pick 1, 3, 6 or 12 months.',
  reason: 'Write a reason (a few words is fine).',
  reason_long: `Keep the reason under ${MAX_REASON} characters.`,
};

// Where the extra time starts: the end of the free year if it is running, else the end of what they have paid for. Pure.
function baseEnd(billing, now = new Date()) {
  const b = billing || {};
  if (candidateFreeYear.isRunning(b, now)) return new Date(b.candidateFreeYear.endsAt);
  const end = b.currentPeriodEnd ? new Date(b.currentPeriodEnd) : null;
  return end && end.getTime() > new Date(now).getTime() ? end : null;
}

// { ok: true, kind, from } or { ok: false, reason }. Pure.
function eligibility(candidate, now = new Date()) {
  const b = (candidate && candidate.billing) || {};
  if (!billingConfig.enabled()) return { ok: false, reason: 'billing_off' };
  if (b.status !== 'active' || !b.subscriptionId) return { ok: false, reason: 'no_subscription' };
  if (b.cancelAtPeriodEnd) return { ok: false, reason: 'cancelling' };
  if (b.hireGift && b.hireGift.status === 'active') return { ok: false, reason: 'hire_gift_active' };
  const from = baseEnd(b, now);
  if (!from) return { ok: false, reason: 'no_end_date' };
  return { ok: true, kind: candidateFreeYear.isRunning(b, now) ? 'free_year' : 'paying', from };
}

// What each choice would do, for the staff page: [{ months, to, ok }]. Pure.
function previews(candidate, now = new Date()) {
  const e = eligibility(candidate, now);
  if (!e.ok) return [];
  return MONTH_CHOICES.map((months) => {
    const to = addMonths(e.from, months);
    return { months, to, ok: to.getTime() - new Date(now).getTime() <= MAX_AHEAD_DAYS * DAY };
  });
}

// Throws .code (see REASONS). Returns { from, to, months, kind, notified }.
async function extend({ candidate, months, reason, notify = true, stripe, now = new Date(), sendEmail, addNote } = {}) {
  months = Number(months);
  if (!MONTH_CHOICES.includes(months)) throw fail('months', REASONS.months);
  const why = String(reason || '').trim();
  if (!why) throw fail('reason', REASONS.reason);
  if (why.length > MAX_REASON) throw fail('reason_long', REASONS.reason_long);
  const e = eligibility(candidate, now);
  if (!e.ok) throw fail(e.reason, REASONS[e.reason]);
  const to = addMonths(e.from, months);
  if (to.getTime() - new Date(now).getTime() > MAX_AHEAD_DAYS * DAY) throw fail('too_far', REASONS.too_far);

  const client = stripe || require('../config/stripe');
  const sub = await client.subscriptions.update(candidate.billing.subscriptionId, { trial_end: unix(to), proration_behavior: 'none' });

  // Stripe is now the truth; bring our copy in step. If this save fails the webhook still syncs the subscription.
  try {
    const fresh = await Candidate.findById(candidate._id);
    if (fresh) {
      sync.applySubscription(fresh.billing, sub, now);
      if (e.kind === 'free_year') {
        fresh.billing.candidateFreeYear.endsAt = to;
        fresh.billing.candidateFreeYear.remind30At = null;
        fresh.billing.candidateFreeYear.remind7At = null;
      }
      fresh.billing.extensions.push({ at: now, months, from: e.from, to, reason: why });
      fresh.markModified('billing');
      await fresh.save();
    }
  } catch (err) { console.error('Could not save the membership extension (the webhook will sync Stripe):', err.message); }

  const day = (d) => new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
  try {
    const note = addNote || ((text) => require('./staffNotes').add({ subjectType: 'candidate', subjectId: candidate._id, kind: 'note', text }));
    await note(`Added ${months} month${months === 1 ? '' : 's'} of free membership: was until ${day(e.from)}, now until ${day(to)}. Reason: ${why}`);
  } catch (err) { console.error('Could not write the extension staff note:', err.message); }

  let notified = false;
  if (notify && candidate.email && candidate.emailVerifiedAt) {
    try {
      const send = sendEmail || require('./emailService').sendMembershipExtendedEmail;
      await send(candidate, { months, endsAt: to });
      notified = true;
    } catch (err) { console.error('Could not send the extension email:', err.message); }
  }
  return { from: e.from, to, months, kind: e.kind, notified };
}

module.exports = { MONTH_CHOICES, REASONS, MAX_REASON, baseEnd, eligibility, previews, extend, addMonths };
