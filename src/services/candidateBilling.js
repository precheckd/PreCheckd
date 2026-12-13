// Candidate membership: $79 one-time verification fee (waived for the first 1,000) plus $15/month or $120/year,
// taken in one Stripe Checkout before the ID check. The first 1,000 (founding) candidates also get their first YEAR
// free with no card: the Checkout starts a 365-day Stripe trial that cancels itself if no card has been added by then.
const Candidate = require('../models/Candidate');
const plans = require('./billingPlans');
const sync = require('./billingSync');

async function foundingTaken(now = new Date()) {
  const cutoff = new Date(new Date(now).getTime() - plans.RESERVE_MINUTES * 60000);
  return Candidate.countDocuments({
    'billing.founding.wave': 1,
    $or: [
      { 'billing.founding.lockedAt': { $ne: null }, 'billing.status': { $in: ['active', 'past_due', 'unpaid', 'canceled'] } },
      { 'billing.founding.lockedAt': null, 'billing.founding.reservedAt': { $gt: cutoff } },
    ],
  });
}

// A founding spot, once earned, is kept even if the person later lapses: it only decides the $79 fee, which is paid once.
async function foundingSpotsLeft(now) {
  return Math.max(0, plans.FOUNDING_CANDIDATES - await foundingTaken(now));
}

const alreadyFounding = (c) => Boolean(c.billing && c.billing.founding && c.billing.founding.lockedAt);
const hadFee = (c) => Boolean(c.billing && c.billing.verificationFee && c.billing.verificationFee.paidAt);
const usedFreeYear = (c) => Boolean(c.billing && c.billing.candidateFreeYear && c.billing.candidateFreeYear.startedAt);

// Sets keys on the nested verificationFee object one by one (works for Mongoose nested paths and plain objects).
function setFee(candidate, patch) {
  if (!candidate.billing.verificationFee) candidate.billing.verificationFee = {};
  Object.keys(patch).forEach((k) => { candidate.billing.verificationFee[k] = patch[k]; });
}

async function ensureCustomer(stripe, candidate) {
  if (candidate.billing.customerId) return candidate.billing.customerId;
  const customer = await stripe.customers.create({
    email: candidate.email,
    name: [candidate.firstName, candidate.lastName].filter(Boolean).join(' ') || undefined,
    phone: candidate.phone || undefined,
    metadata: { ownerType: 'candidate', ownerId: String(candidate._id) },
  });
  candidate.billing.customerId = customer.id;
  await candidate.save();
  return customer.id;
}

async function startCheckout({ stripe, candidate, interval, baseUrl, successPath, cancelPath, now = new Date() }) {
  // The waived verification fee is a one-time offer: a returning person who already had it pays it.
  const prev = await require('./accountDeletion').previous({ email: candidate.email, phone: candidate.phone });
  const choice = plans.chooseCandidatePlan({
    interval, foundingSpotsLeft: prev && prev.hadWaivedFee ? 0 : await foundingSpotsLeft(now), alreadyFounding: alreadyFounding(candidate),
    hadFee: hadFee(candidate), idVerified: Boolean(candidate.isIdentityVerified), usedFreeYear: usedFreeYear(candidate),
  });
  if (!choice) { const e = new Error('Pick monthly or annual.'); e.code = 'bad_interval'; throw e; }
  if (candidate.billing.status === 'active') { const e = new Error('Already subscribed.'); e.code = 'already_active'; throw e; }

  const customerId = await ensureCustomer(stripe, candidate);
  const lineItems = [{ price: await plans.ensurePrice(stripe, choice.plan), quantity: 1 }];
  if (choice.feeDue) lineItems.push({ price: await plans.ensurePrice(stripe, 'candidate_fee'), quantity: 1 });

  // Hold the founding spot while they pay.
  const f = candidate.billing.founding || {};
  if (choice.founding && !alreadyFounding(candidate)) {
    candidate.billing.founding = { wave: 1, priceCents: 0, reservedAt: new Date(now), lockedAt: null };
  } else if (!choice.founding && !alreadyFounding(candidate) && f.wave) {
    candidate.billing.founding = { wave: null, priceCents: null, reservedAt: null, lockedAt: null };
  }
  setFee(candidate, { waived: choice.founding });
  if (candidate.billing.status === 'none') candidate.billing.status = 'incomplete';
  await candidate.save();

  const owner = { ownerType: 'candidate', ownerId: String(candidate._id) };
  const meta = Object.assign({}, owner, { verificationFee: choice.feeDue ? '1' : '0' });
  const subscriptionData = { metadata: owner };
  const params = {
    mode: 'subscription',
    customer: customerId,
    client_reference_id: String(candidate._id),
    line_items: lineItems,
    automatic_tax: { enabled: true },
    billing_address_collection: 'required',
    customer_update: { address: 'auto', name: 'auto' },
    allow_promotion_codes: false,
    metadata: meta,
    subscription_data: subscriptionData,
    success_url: `${baseUrl}${successPath}${successPath.includes('?') ? '&' : '?'}session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${baseUrl}${cancelPath}`,
  };
  if (choice.freeYear) {
    // A free year with no card: Stripe asks for a card only if something is due today (nothing is), and when the trial ends
    // with no card on file the subscription cancels itself, so nobody is ever charged by surprise.
    meta.candidateFreeYear = '1';
    params.payment_method_collection = 'if_required';
    subscriptionData.trial_period_days = plans.CANDIDATE_FREE_DAYS;
    subscriptionData.trial_settings = { end_behavior: { missing_payment_method: 'cancel' } };
  }
  const session = await stripe.checkout.sessions.create(params);
  return { url: session.url, plan: choice.plan, founding: choice.founding, feeDue: choice.feeDue, freeYear: Boolean(choice.freeYear) };
}

// Remembers that this person has had their free year (when it started and when it ends). Safe to call twice. Returns true if set.
function recordFreeYear(candidate, subscription, sessionMetadata, now = new Date()) {
  if (!sessionMetadata || sessionMetadata.candidateFreeYear !== '1') return false;
  if (usedFreeYear(candidate)) return false;
  const endSecs = subscription && subscription.trial_end;
  if (!endSecs) return false;
  candidate.billing.candidateFreeYear = { startedAt: new Date(now), endsAt: new Date(endSecs * 1000), remind30At: null, remind7At: null };
  return true;
}

// Marks the fee as paid when a paid session says it included one. Safe to call twice.
function recordFee(candidate, sessionMetadata, now = new Date()) {
  if (sessionMetadata && sessionMetadata.verificationFee === '1' && !(candidate.billing.verificationFee && candidate.billing.verificationFee.paidAt)) {
    setFee(candidate, { paidAt: new Date(now) });
  }
}

async function confirmReturn({ stripe, candidate, sessionId, now = new Date() }) {
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (!session || session.client_reference_id !== String(candidate._id)) { const e = new Error('That payment is not yours.'); e.code = 'mismatch'; throw e; }
  if (session.mode !== 'subscription' || !session.subscription) { const e = new Error('Not a subscription.'); e.code = 'not_subscription'; throw e; }
  // A free-year checkout has nothing due today, so Stripe calls it 'no_payment_required' and not 'paid'.
  const freeYear = session.payment_status === 'no_payment_required' && Boolean(session.metadata && session.metadata.candidateFreeYear === '1');
  if (session.payment_status !== 'paid' && !freeYear) return { paid: false };
  const subId = typeof session.subscription === 'object' ? session.subscription.id : session.subscription;
  const sub = await stripe.subscriptions.retrieve(subId);
  const before = require('./billingEmails').stateOf(candidate.billing);
  sync.applySubscription(candidate.billing, sub, now);
  recordFee(candidate, session.metadata, now);
  recordFreeYear(candidate, sub, session.metadata, now);
  await candidate.save();
  await require('./billingEmails').notifyChange('candidate', candidate, before);
  return { paid: candidate.billing.status === 'active', freeYear };
}

async function portalUrl({ stripe, candidate, returnUrl }) {
  if (!candidate.billing.customerId) { const e = new Error('No billing account yet.'); e.code = 'no_customer'; throw e; }
  const s = await stripe.billingPortal.sessions.create({ customer: candidate.billing.customerId, return_url: returnUrl });
  return s.url;
}

module.exports = { foundingTaken, foundingSpotsLeft, startCheckout, confirmReturn, recordFee, recordFreeYear, portalUrl, alreadyFounding, hadFee, usedFreeYear };
