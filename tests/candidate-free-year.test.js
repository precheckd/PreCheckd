// Run: node tests/candidate-free-year.test.js
// The free first year for the first 1,000 candidates: who gets it, what the checkout asks Stripe for, how the return and
// webhook record it, how it ends, the two reminders, and the "joined" count. Stripe and the database are stubbed.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.BILLING_ENABLED = 'true';
const assert = require('assert');
const plans = require('../src/services/billingPlans');
const Candidate = require('../src/models/Candidate');
const Recruiter = require('../src/models/Recruiter');
const BillingEvent = require('../src/models/BillingEvent');
const cb = require('../src/services/candidateBilling');
const fy = require('../src/services/candidateFreeYear');
const webhook = require('../src/services/billingWebhook');
const membership = require('../src/services/membership');
const siteStats = require('../src/services/siteStats');
require('../src/models/DeletedAccount').find = async () => [];

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }
const DAY = 86400000;
const now = new Date('2026-12-14T15:00:00Z'); // 10am Eastern
const secs = (d) => Math.floor(d.getTime() / 1000);
const trialEnd = new Date(now.getTime() + 365 * DAY);

function newCandidate(over) {
  return Object.assign({ _id: 'c1', email: 'a@b.com', firstName: 'A', lastName: 'B', isIdentityVerified: false,
    billing: { status: 'none', customerId: null, founding: {}, verificationFee: { paidAt: null, waived: false }, candidateFreeYear: {} }, save: async function () {} }, over || {});
}
function fakeStripe(capture) {
  return {
    customers: { create: async () => ({ id: 'cus_c' }) },
    prices: { list: async ({ lookup_keys }) => ({ data: [{ id: 'price_' + lookup_keys[0] }] }), create: async () => { throw new Error('should not create'); } },
    checkout: { sessions: { create: async (a) => { capture.args = a; return { url: 'https://stripe.test/c' }; } } },
  };
}
const trialSub = { id: 'sub_f', customer: 'cus_c', status: 'trialing', cancel_at_period_end: false, trial_end: secs(trialEnd), current_period_end: secs(trialEnd),
  items: { data: [{ price: { recurring: { interval: 'month' } } }] } };

(async () => {
  const f = (o) => plans.chooseCandidatePlan(Object.assign({ interval: 'monthly', foundingSpotsLeft: 5, alreadyFounding: false, hadFee: false, idVerified: false, usedFreeYear: false }, o));

  await t('who gets the free year: a new founding spot, once', async () => {
    delete process.env.CANDIDATE_FREE_YEAR;
    assert.strictEqual(f({}).freeYear, true);
    assert.strictEqual(f({ foundingSpotsLeft: 0 }).freeYear, false, 'no spots left');
    assert.strictEqual(f({ alreadyFounding: true, foundingSpotsLeft: 0 }).freeYear, false, 'already paid before and came back');
    assert.strictEqual(f({ usedFreeYear: true }).freeYear, false, 'had it already');
  });
  await t('CANDIDATE_FREE_YEAR=off stops offering it', async () => {
    process.env.CANDIDATE_FREE_YEAR = 'off';
    assert.strictEqual(f({}).freeYear, false);
    assert.strictEqual(plans.candidateFreeYearOn(), false);
    delete process.env.CANDIDATE_FREE_YEAR;
    assert.strictEqual(plans.candidateFreeYearOn(), true);
  });

  await t('checkout for a free year: no card collected, 365-day trial that cancels itself, no fee, flagged', async () => {
    plans.clearCache(); Candidate.countDocuments = async () => 0;
    const c = newCandidate(); const cap = {};
    const out = await cb.startCheckout({ stripe: fakeStripe(cap), candidate: c, interval: 'monthly', baseUrl: 'https://precheckd.com', successPath: '/candidate-billing/return', cancelPath: '/x', now });
    const a = cap.args;
    assert.strictEqual(out.freeYear, true);
    assert.strictEqual(a.payment_method_collection, 'if_required');
    assert.strictEqual(a.subscription_data.trial_period_days, 365);
    assert.deepStrictEqual(a.subscription_data.trial_settings, { end_behavior: { missing_payment_method: 'cancel' } });
    assert.strictEqual(a.metadata.candidateFreeYear, '1');
    assert.strictEqual(a.line_items.length, 1);
    assert.strictEqual(a.metadata.verificationFee, '0');
    assert.deepStrictEqual(a.automatic_tax, { enabled: true }, 'sales tax still switched on for when a card is added');
  });
  await t('checkout after the 1,000 are taken is a normal paid checkout: no trial, card required', async () => {
    plans.clearCache(); Candidate.countDocuments = async () => 1000;
    const c = newCandidate(); const cap = {};
    const out = await cb.startCheckout({ stripe: fakeStripe(cap), candidate: c, interval: 'monthly', baseUrl: '', successPath: '/r', cancelPath: '/x', now });
    assert.strictEqual(out.freeYear, false);
    assert.strictEqual(cap.args.payment_method_collection, undefined);
    assert.strictEqual(cap.args.subscription_data.trial_period_days, undefined);
    assert.strictEqual(cap.args.metadata.candidateFreeYear, undefined);
    assert.strictEqual(cap.args.line_items.length, 2); // plan + the $79 fee
  });
  await t('someone who already had a free year does not get a second one', async () => {
    plans.clearCache(); Candidate.countDocuments = async () => 0;
    const c = newCandidate({ billing: { status: 'canceled', customerId: 'cus_c', founding: { wave: 1, reservedAt: now, lockedAt: null }, verificationFee: {}, candidateFreeYear: { startedAt: new Date(now.getTime() - 400 * DAY), endsAt: new Date(now.getTime() - 35 * DAY) } } });
    const cap = {};
    const out = await cb.startCheckout({ stripe: fakeStripe(cap), candidate: c, interval: 'monthly', baseUrl: '', successPath: '/r', cancelPath: '/x', now });
    assert.strictEqual(out.freeYear, false);
    assert.strictEqual(cap.args.payment_method_collection, undefined);
  });

  await t('return from Checkout with nothing due: becomes a member, records the free year, spot locked', async () => {
    const c = newCandidate({ billing: { status: 'incomplete', customerId: 'cus_c', founding: { wave: 1, reservedAt: now, lockedAt: null }, verificationFee: { paidAt: null, waived: true }, candidateFreeYear: {} } });
    const st = (s) => ({ checkout: { sessions: { retrieve: async () => s } }, subscriptions: { retrieve: async () => trialSub } });
    const session = { client_reference_id: 'c1', mode: 'subscription', subscription: 's', payment_status: 'no_payment_required', metadata: { candidateFreeYear: '1', verificationFee: '0' } };
    const r = await cb.confirmReturn({ stripe: st(session), candidate: c, sessionId: 'cs', now });
    assert.strictEqual(r.paid, true); assert.strictEqual(r.freeYear, true);
    assert.strictEqual(c.billing.status, 'active');
    assert.ok(c.billing.founding.lockedAt);
    assert.strictEqual(c.billing.candidateFreeYear.endsAt.getTime(), trialEnd.getTime());
    assert.strictEqual(membership.isMember(c, now), true);
    assert.strictEqual(fy.isRunning(c.billing, now), true);
  });
  await t('"no payment required" WITHOUT the free-year flag is not treated as paid', async () => {
    const c = newCandidate({ billing: { status: 'incomplete', customerId: 'cus_c', founding: {}, verificationFee: {}, candidateFreeYear: {} } });
    const st = { checkout: { sessions: { retrieve: async () => ({ client_reference_id: 'c1', mode: 'subscription', subscription: 's', payment_status: 'no_payment_required', metadata: {} }) } }, subscriptions: { retrieve: async () => trialSub } };
    const r = await cb.confirmReturn({ stripe: st, candidate: c, sessionId: 'cs', now });
    assert.strictEqual(r.paid, false); assert.strictEqual(c.billing.status, 'incomplete');
  });
  await t('recording the free year twice does not move its dates', async () => {
    const c = newCandidate();
    assert.strictEqual(cb.recordFreeYear(c, trialSub, { candidateFreeYear: '1' }, now), true);
    const first = c.billing.candidateFreeYear.endsAt.getTime();
    assert.strictEqual(cb.recordFreeYear(c, Object.assign({}, trialSub, { trial_end: secs(new Date(trialEnd.getTime() + 9 * DAY)) }), { candidateFreeYear: '1' }, now), false);
    assert.strictEqual(c.billing.candidateFreeYear.endsAt.getTime(), first);
    assert.strictEqual(cb.recordFreeYear(newCandidate(), trialSub, {}, now), false, 'no flag, no free year');
  });
  await t('webhook: the free-year checkout makes them a member and records the year once', async () => {
    const events = new Map();
    BillingEvent.create = async (d) => { if (events.has(d.eventId)) { const e = new Error('dup'); e.code = 11000; throw e; } events.set(d.eventId, d); return d; };
    BillingEvent.updateOne = async () => {}; BillingEvent.deleteOne = async (q) => { events.delete(q.eventId); };
    const c = newCandidate({ billing: { status: 'incomplete', customerId: 'cus_c', founding: { wave: 1, reservedAt: now, lockedAt: null }, verificationFee: { paidAt: null, waived: true }, candidateFreeYear: {} } });
    Candidate.findById = async (id) => (id === 'c1' ? c : null); Candidate.findOne = async () => null; Recruiter.findById = async () => null; Recruiter.findOne = async () => null;
    const ev = { id: 'evt_f1', type: 'checkout.session.completed', data: { object: { mode: 'subscription', subscription: 'sub_f', customer: 'cus_c', payment_status: 'no_payment_required', metadata: { ownerType: 'candidate', ownerId: 'c1', verificationFee: '0', candidateFreeYear: '1' } } } };
    await webhook.handleEvent(ev, { stripe: { subscriptions: { retrieve: async () => trialSub } }, now });
    assert.strictEqual(c.billing.status, 'active');
    assert.ok(c.billing.candidateFreeYear.startedAt);
    assert.strictEqual(c.billing.verificationFee.paidAt, null, 'no fee was paid, none recorded');
  });

  await t('when the trial ends with no card Stripe cancels it: membership is over, never charged', async () => {
    const c = newCandidate({ billing: { status: 'active', founding: { wave: 1, lockedAt: now }, currentPeriodEnd: trialEnd, candidateFreeYear: { startedAt: now, endsAt: trialEnd } } });
    const after = new Date(trialEnd.getTime() + DAY);
    const sync = require('../src/services/billingSync');
    sync.applySubscription(c.billing, { id: 'sub_f', customer: 'cus_c', status: 'canceled', cancel_at_period_end: false, items: { data: [] } }, after);
    assert.strictEqual(c.billing.status, 'canceled');
    assert.strictEqual(membership.isMember(c, after), false);
    assert.strictEqual(fy.isRunning(c.billing, after), false);
  });

  await t('reminders are due 30 and 7 days before the end, once each', async () => {
    const f1 = { startedAt: now, endsAt: new Date(now.getTime() + 40 * DAY) };
    assert.strictEqual(fy.reminderDue(f1, now), null);
    assert.strictEqual(fy.reminderDue(f1, new Date(now.getTime() + 10 * DAY)), 30);
    assert.strictEqual(fy.reminderDue(Object.assign({}, f1, { remind30At: now }), new Date(now.getTime() + 10 * DAY)), null);
    assert.strictEqual(fy.reminderDue(f1, new Date(now.getTime() + 34 * DAY)), 7);
    assert.strictEqual(fy.reminderDue(Object.assign({}, f1, { remind7At: now }), new Date(now.getTime() + 34 * DAY)), null);
    assert.strictEqual(fy.reminderDue(f1, new Date(now.getTime() + 41 * DAY)), null, 'already over');
    assert.strictEqual(fy.reminderDue({}, now), null);
  });

  function stubReminderDb(list) {
    const updates = [];
    Candidate.find = async () => list;
    Candidate.updateOne = async (q, u) => {
      const c = list.find((x) => x._id === q._id);
      const field = Object.keys(q).find((k) => k.startsWith('billing.candidateFreeYear.'));
      const key = field && field.split('.').pop();
      if (c && field && c.billing.candidateFreeYear[key]) return { modifiedCount: 0 };
      Object.keys(u.$set).forEach((k) => { if (c) c.billing.candidateFreeYear[k.split('.').pop()] = u.$set[k]; });
      updates.push(u); return { modifiedCount: 1 };
    };
    return updates;
  }
  const dueCand = () => newCandidate({ _id: 'r1', emailVerifiedAt: now, billing: { customerId: 'cus_r', candidateFreeYear: { startedAt: new Date(now.getTime() - 340 * DAY), endsAt: new Date(now.getTime() + 25 * DAY), remind30At: null, remind7At: null } } });
  await t('hourly job sends the 30-day reminder once, in the daytime', async () => {
    const c = dueCand(); stubReminderDb([c]); const sent = [];
    const r1 = await fy.runFreeYearReminders({ now, sendEmail: async (cand, d) => sent.push(d), hasCard: async () => false });
    assert.strictEqual(r1.sent, 1); assert.strictEqual(sent[0].daysLeft, 30);
    const r2 = await fy.runFreeYearReminders({ now, sendEmail: async (cand, d) => sent.push(d), hasCard: async () => false });
    assert.strictEqual(r2.sent, 0, 'not twice');
  });
  await t('no reminder at night (Eastern)', async () => {
    const c = dueCand(); stubReminderDb([c]); const sent = [];
    const night = new Date('2026-12-14T07:00:00Z'); // 2am Eastern
    const r = await fy.runFreeYearReminders({ now: night, sendEmail: async () => sent.push(1), hasCard: async () => false });
    assert.strictEqual(r.sent, 0); assert.strictEqual(sent.length, 0);
  });
  await t('someone who already added a card is not emailed and is not asked again', async () => {
    const c = dueCand(); stubReminderDb([c]); const sent = [];
    const r = await fy.runFreeYearReminders({ now, sendEmail: async () => sent.push(1), hasCard: async () => true });
    assert.strictEqual(r.sent, 0); assert.strictEqual(r.skippedHasCard, 1); assert.strictEqual(sent.length, 0);
    assert.ok(c.billing.candidateFreeYear.remind7At, 'both reminders are closed off');
  });
  await t('a failed send is released so the next hour retries it', async () => {
    const c = dueCand(); stubReminderDb([c]);
    const r = await fy.runFreeYearReminders({ now, sendEmail: async () => { throw new Error('boom'); }, hasCard: async () => false });
    assert.strictEqual(r.sent, 0); assert.strictEqual(c.billing.candidateFreeYear.remind30At, null);
  });
  await t('the free-year reminder email function exists', async () => {
    const email = require('../src/services/emailService');
    assert.strictEqual(typeof email.sendFreeYearReminderEmail, 'function');
  });

  await t('the welcome email for a free year says nothing is charged; a paid start still mentions the receipt', async () => {
    const be = require('../src/services/billingEmails');
    const free = be.notice('started', 'candidate', { plan: 'monthly', freeYearEnds: trialEnd });
    const text = free.paragraphs.join(' ');
    assert.ok(/free year/i.test(text) && /Nothing is charged/.test(text) && /simply ends/.test(text));
    assert.ok(!/receipt/i.test(text));
    assert.ok(/receipt/i.test(be.notice('started', 'candidate', { plan: 'monthly' }).paragraphs.join(' ')));
  });

  await t('homepage counts: "joined" and "verified" show only once big enough, and both are real counts', async () => {
    const asked = [];
    Candidate.countDocuments = async (q) => { asked.push(q); return q && q.isIdentityVerified ? 20 : 30; };
    Recruiter.countDocuments = async () => 0;
    require('../src/models/ConnectionRequest').countDocuments = async () => 0;
    siteStats._resetCache();
    const items = await siteStats.getTickerItems({ now: 1 });
    const by = Object.fromEntries(items.map((i) => [i.key, i]));
    assert.strictEqual(by.joined.value, 30); assert.strictEqual(by.candidates.value, 20);
    assert.ok(/joined/.test(by.joined.label)); assert.ok(/verified/.test(by.candidates.label));
    assert.ok(asked.some((q) => q['billing.status']), 'joined counts people who started a membership');
    Candidate.countDocuments = async (q) => (q && q.isIdentityVerified ? 5 : 10);
    siteStats._resetCache();
    assert.deepStrictEqual(await siteStats.getTickerItems({ now: 1 }), [], 'too small to help: hidden');
  });

  console.log(`${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
