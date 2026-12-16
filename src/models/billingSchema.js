// Subscription state kept on a Recruiter or Candidate. Stripe is the source of truth; the webhook keeps this in step.
const mongoose = require('mongoose');

// status mirrors Stripe: incomplete, active, past_due, canceled, unpaid. `none` = never subscribed.
const billingSchema = new mongoose.Schema({
  customerId: { type: String, default: null },
  subscriptionId: { type: String, default: null },
  plan: { type: String, enum: [null, 'monthly', 'annual'], default: null },
  status: { type: String, enum: ['none', 'incomplete', 'active', 'past_due', 'canceled', 'unpaid'], default: 'none' },
  currentPeriodEnd: { type: Date, default: null },
  // First time the membership became active. Candidate test credits reset on this day each month.
  memberSince: { type: Date, default: null },
  // Set when a payment fails: access continues until this moment (14 days), then the account lapses.
  graceUntil: { type: Date, default: null },
  cancelAtPeriodEnd: { type: Boolean, default: false },
  // Candidates only: the one-time verification fee ($79, or waived for the first 1,000).
  verificationFee: {
    paidAt: { type: Date, default: null },
    waived: { type: Boolean, default: false }
  },
  // Recruiters only: founding wave and the locked annual price in cents while subscribed.
  founding: {
    wave: { type: Number, default: null },
    priceCents: { type: Number, default: null },
    // true for the Founders (steps 1-2): price locked while subscribed. false for Early Access: first-year price only.
    locked: { type: Boolean, default: false },
    // reservedAt: a spot is held while the person is at Stripe Checkout (35 minutes). lockedAt: payment landed.
    reservedAt: { type: Date, default: null },
    lockedAt: { type: Date, default: null }
  },
  // Recruiters only: the invite-only free year (a Stripe trial). Set when the invite is used; see services/freeYear.js.
  // model 'award' (from Dec 15): a free first month; posting 3 jobs adds a free year (status ok -> awarded). Records without
  // `model` are on the older terms (the 3-in-30-days bar, then keep 2) and keep them: status ok = meeting the bar, warned =
  // missed it and inside the 30-day cure window, ended = free year over (charged early, or the year simply ran out).
  freeYear: {
    inviteId: { type: mongoose.Schema.Types.ObjectId, default: null },
    startedAt: { type: Date, default: null },
    trialEnd: { type: Date, default: null },
    model: { type: String, enum: [null, 'award'], default: null },
    status: { type: String, enum: [null, 'ok', 'warned', 'awarded', 'ended'], default: null },
    awardedAt: { type: Date, default: null },
    flaggedAt: { type: Date, default: null },
    flagReason: { type: String, default: null },
    postedMetAt: { type: Date, default: null },
    warnedAt: { type: Date, default: null },
    cureBy: { type: Date, default: null },
    reminderSentAt: { type: Date, default: null },
    reason: { type: String, default: null },
    endedAt: { type: Date, default: null },
    endedReason: { type: String, default: null }
  },
  // Candidates only: the 6 free months given when a hire through PreCheckd is confirmed by both sides (services/hireGift.js).
  // It is a Stripe trial plus a cancel date, so nothing is charged and the membership ends by itself unless they keep it.
  // status: active = gift running, kept = they chose to continue (the card is charged when it ends), ended = it ran out.
  hireGift: {
    jobId: { type: mongoose.Schema.Types.ObjectId, default: null },
    status: { type: String, enum: [null, 'active', 'kept', 'ended'], default: null },
    grantedAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    keptAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    remind14At: { type: Date, default: null },
    remind3At: { type: Date, default: null }
  },
  // Candidates only: the free first year for the first 1,000 (a Stripe trial with no card; services/candidateFreeYear.js).
  // It ends by itself: with no card added the membership just ends. remind30At / remind7At guard the two reminder emails.
  candidateFreeYear: {
    startedAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    remind30At: { type: Date, default: null },
    remind7At: { type: Date, default: null }
  },
  // Candidates only: free time added by staff (customer service, beta testers). Newest last; see services/memberExtension.js.
  extensions: {
    type: [{
      at: { type: Date, default: Date.now },
      months: { type: Number, default: 0 },
      from: { type: Date, default: null },
      to: { type: Date, default: null },
      reason: { type: String, default: '' }
    }],
    default: []
  },
  // Recruiters only: the step-up posting tier (10 or 25 open postings, monthly or yearly) as a separate subscription; the
  // plan includes 5. `quantity` is how many postings it adds beyond the 5 (the old per-slot plan used it directly).
  slots: {
    subscriptionId: { type: String, default: null },
    itemId: { type: String, default: null },
    quantity: { type: Number, default: 0 },
    status: { type: String, default: 'none' },
    tier: { type: Number, default: null },
    interval: { type: String, default: null },
    cancelAtPeriodEnd: { type: Boolean, default: false },
    currentPeriodEnd: { type: Date, default: null }
  },
  // Recruiters only: job-title test credits bought in packs before Dec 7 (no longer sold). They do not expire. Spent ones are
  // counted from TestRequest rows (see services/testRequests.js), so this is the lifetime total bought.
  testCreditsPurchased: { type: Number, default: 0 },
  // Recruiters only: extra test credits Kent granted by hand after a request. They never expire either.
  testCreditsGranted: { type: Number, default: 0 },
  // Checkout sessions already turned into credits or slots, so a page reload plus a webhook cannot do it twice.
  fulfilledSessions: { type: [String], default: [] }
}, { _id: false });

module.exports = billingSchema;
