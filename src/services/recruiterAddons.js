// Recruiter add-ons: a step-up posting tier (10 or 25 open postings, a separate subscription, monthly or yearly), and the
// credits left over from test-credit packs sold before Dec 7 (packs are no longer sold; extra credits are granted by hand,
// see recruiterCredits.js). The tier needs an active membership.
const plans = require('./billingPlans');
const membership = require('./membership');
const sync = require('./billingSync');

const err = (code, msg) => { const e = new Error(msg || code); e.code = code; return e; };
const whole = (v) => Math.floor(Number(v));

function needMember(recruiter) {
  if (!membership.isMember(recruiter)) throw err('not_member', 'Start your membership first.');
}

const dateOf = (sec) => (sec ? new Date(Number(sec) * 1000) : null);

// Stripe subscription -> our slots block. The price says which tier it is; a subscription on the old per-slot price
// (test accounts only) keeps counting by its quantity.
function applySlotSubscription(billing, sub) {
  const item = sub.items && sub.items.data && sub.items.data[0];
  const known = plans.tierOfPriceKey(item && item.price && item.price.lookup_key);
  const gone = sub.status === 'canceled' || sub.status === 'incomplete_expired';
  billing.slots = {
    subscriptionId: sub.id,
    itemId: item ? item.id : (billing.slots && billing.slots.itemId) || null,
    quantity: gone ? 0 : known ? known.extra : (item && Number(item.quantity)) || 0,
    tier: gone || !known ? null : known.tier,
    interval: gone || !known ? null : known.interval,
    status: sync.mapStatus(sub.status),
    cancelAtPeriodEnd: !gone && Boolean(sub.cancel_at_period_end),
    currentPeriodEnd: dateOf(sub.current_period_end || (item && item.current_period_end)),
  };
  return billing.slots;
}

// ---- posting tiers ---------------------------------------------------------------------------------------
// `tier` is how many postings can be open: 5 (the plan alone, which ends a paid tier at the end of its period), 10 or 25.
// `interval` is 'month' or 'year' for a paid tier. First purchase goes through Checkout; later changes update the
// subscription directly. `openCount` is how many postings are open now: nobody can pick a tier smaller than what they use.
async function setTier({ stripe, recruiter, tier, interval, openCount = 0, baseUrl }) {
  needMember(recruiter);
  const t = whole(tier);
  const spec = plans.SLOT_TIERS.find((x) => x.tier === t);
  if (t !== plans.BASE_OPEN_POSTINGS && !spec) throw err('bad_quantity', 'Choose 5, 10 or 25 open postings.');
  if (spec && !['month', 'year'].includes(interval)) throw err('bad_quantity', 'Choose monthly or yearly.');
  if (t < openCount) throw err('in_use', 'Close some postings first: you have more open than that.');
  const slots = recruiter.billing.slots || {};
  const live = slots.subscriptionId && (slots.status === 'active' || slots.status === 'past_due');

  if (!spec) { // back to the 5 in the plan: the paid tier stops at the end of what was paid for
    if (!live) throw err('bad_quantity', 'You are already on the plan\'s 5 postings.');
    const sub = await stripe.subscriptions.update(slots.subscriptionId, { cancel_at_period_end: true });
    applySlotSubscription(recruiter.billing, sub);
    await recruiter.save();
    return { updated: true, sub };
  }
  const priceId = await plans.ensurePrice(stripe, spec[interval]);
  if (live) {
    const sub = await stripe.subscriptions.update(slots.subscriptionId, {
      items: [{ id: slots.itemId, price: priceId, quantity: 1 }], proration_behavior: 'create_prorations', cancel_at_period_end: false,
    });
    applySlotSubscription(recruiter.billing, sub);
    await recruiter.save();
    return { updated: true, sub };
  }
  const owner = { ownerType: 'recruiter', ownerId: String(recruiter._id), kind: 'slots', tier: String(t) };
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription', customer: recruiter.billing.customerId, client_reference_id: String(recruiter._id),
    line_items: [{ price: priceId, quantity: 1 }],
    automatic_tax: { enabled: true }, billing_address_collection: 'required', customer_update: { address: 'auto', name: 'auto' },
    metadata: owner, subscription_data: { metadata: owner },
    success_url: `${baseUrl}/billing/addon-return?session_id={CHECKOUT_SESSION_ID}`, cancel_url: `${baseUrl}/billing?canceled=1`,
  });
  return { url: session.url };
}

// Turns a paid pack session into credits, once. Returns true if credits were added now.
function fulfillPack(recruiter, session) {
  if (!session || session.payment_status !== 'paid' || !session.metadata || session.metadata.kind !== 'credit_pack') return false;
  const b = recruiter.billing;
  if ((b.fulfilledSessions || []).includes(session.id)) return false;
  const packs = Math.max(0, Math.min(plans.MAX_PACKS_AT_ONCE, whole(session.metadata.packs) || 0));
  b.testCreditsPurchased = (b.testCreditsPurchased || 0) + packs * plans.CREDITS_PER_PACK;
  b.fulfilledSessions = [...(b.fulfilledSessions || []), session.id].slice(-25);
  return true;
}

// Back from Checkout (either kind): do not wait for the webhook.
async function confirmReturn({ stripe, recruiter, sessionId }) {
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (!session || session.client_reference_id !== String(recruiter._id)) throw err('mismatch', 'That payment is not yours.');
  const kind = session.metadata && session.metadata.kind;
  if (kind === 'credit_pack') {
    const added = fulfillPack(recruiter, session);
    if (added) await recruiter.save();
    return { kind, done: session.payment_status === 'paid' };
  }
  if (kind === 'slots' && session.subscription && session.payment_status === 'paid') {
    const subId = typeof session.subscription === 'object' ? session.subscription.id : session.subscription;
    applySlotSubscription(recruiter.billing, await stripe.subscriptions.retrieve(subId));
    await recruiter.save();
    return { kind, done: true };
  }
  return { kind, done: false };
}

module.exports = { applySlotSubscription, setTier, fulfillPack, confirmReturn };
