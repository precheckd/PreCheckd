// Run: node tests/billing-addons.test.js
// Recruiter add-ons: posting tiers (10 / 25, monthly or yearly), old credit packs, and how extra credits are spent.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.BILLING_ENABLED = 'true';
process.env.MOCK_EMAIL = 'true';
const assert = require('assert');
const plans = require('../src/services/billingPlans');
const addons = require('../src/services/recruiterAddons');
const membership = require('../src/services/membership');
const BillingEvent = require('../src/models/BillingEvent');
const Recruiter = require('../src/models/Recruiter');
const Candidate = require('../src/models/Candidate');
const TestRequest = require('../src/models/TestRequest');
const webhook = require('../src/services/billingWebhook');
const testRequests = require('../src/services/testRequests');
const emailService = require('../src/services/emailService');
const sentEmails = [];
emailService.sendBillingNoticeEmail = async (to, first, notice) => { sentEmails.push(notice.subject); };

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }
const now = new Date('2026-11-14T12:00:00Z');
const memberBilling = (extra) => Object.assign({ status: 'active', customerId: 'cus_1', subscriptionId: 'sub_main', slots: { status: 'none', quantity: 0 }, testCreditsPurchased: 0, fulfilledSessions: [] }, extra);
const mk = (extra) => ({ _id: 'r1', email: 'r@co.com', firstName: 'R', billing: memberBilling(extra), save: async function () { this.saves = (this.saves || 0) + 1; } });

(async () => {
  await t('the posting tiers are 10 and 25 open postings, monthly or yearly, with the agreed prices', async () => {
    const price = (k) => plans.PLANS[k].cents;
    const [t10, t25] = plans.SLOT_TIERS;
    assert.deepStrictEqual([t10.tier, t10.extra, price(t10.month), price(t10.year)], [10, 5, 7900, 60000]);
    assert.deepStrictEqual([t25.tier, t25.extra, price(t25.month), price(t25.year)], [25, 20, 19900, 159900]);
    // the yearly tier prices keep roughly the base plan's one-third discount (the 25 tier matches it)
    assert.ok(price(t25.year) / (price(t25.month) * 12) < 0.68 && price(t25.year) / (price(t25.month) * 12) > 0.66);
    assert.strictEqual(plans.PLANS.recruiter_credit_pack, undefined); // packs are no longer sold
    assert.deepStrictEqual(plans.tierOfPriceKey(plans.PLANS[t25.year].key), { tier: 25, extra: 20, interval: 'year' });
    assert.strictEqual(plans.tierOfPriceKey('precheckd_recruiter_slot'), null);
  });
  await t('each tier price is created as a plain recurring price on its own interval', async () => {
    plans.clearCache(); const made = [];
    const stripe = { prices: { list: async () => ({ data: [] }), create: async (p) => { made.push(p); return { id: 'p_' + p.lookup_key }; } } };
    await plans.ensurePrice(stripe, 'recruiter_tier10_monthly'); await plans.ensurePrice(stripe, 'recruiter_tier25_annual');
    assert.deepStrictEqual([made[0].unit_amount, made[0].recurring.interval, made[0].billing_scheme], [7900, 'month', undefined]);
    assert.deepStrictEqual([made[1].unit_amount, made[1].recurring.interval], [159900, 'year']);
  });

  await t('choosing a tier the first time goes to Checkout as its own subscription; non-members and bad choices are refused', async () => {
    plans.clearCache(); let args = null;
    const stripe = { prices: { list: async () => ({ data: [{ id: 'price_tier' }] }) }, checkout: { sessions: { create: async (a) => { args = a; return { url: 'https://stripe.test/s' }; } } } };
    const out = await addons.setTier({ stripe, recruiter: mk(), tier: 10, interval: 'year', openCount: 2, baseUrl: 'https://precheckd.com' });
    assert.strictEqual(out.url, 'https://stripe.test/s'); assert.strictEqual(args.mode, 'subscription');
    assert.deepStrictEqual([args.line_items[0].price, args.line_items[0].quantity], ['price_tier', 1]);
    assert.strictEqual(args.metadata.kind, 'slots'); assert.strictEqual(args.metadata.tier, '10'); assert.strictEqual(args.subscription_data.metadata.kind, 'slots');
    assert.deepStrictEqual(args.automatic_tax, { enabled: true });
    await assert.rejects(addons.setTier({ stripe, recruiter: mk({ status: 'none' }), tier: 10, interval: 'month', baseUrl: '' }), (e) => e.code === 'not_member');
    await assert.rejects(addons.setTier({ stripe, recruiter: mk(), tier: 7, interval: 'month', baseUrl: '' }), (e) => e.code === 'bad_quantity');
    await assert.rejects(addons.setTier({ stripe, recruiter: mk(), tier: 10, interval: 'weekly', baseUrl: '' }), (e) => e.code === 'bad_quantity');
    await assert.rejects(addons.setTier({ stripe, recruiter: mk(), tier: 5, baseUrl: '' }), (e) => e.code === 'bad_quantity'); // nothing to end
    await assert.rejects(addons.setTier({ stripe, recruiter: mk(), tier: 10, interval: 'month', openCount: 11, baseUrl: '' }), (e) => e.code === 'in_use');
  });
  await t('changing tier later swaps the price on the same subscription; going back to 5 ends it at the period end; never below the postings in use', async () => {
    plans.clearCache();
    const r = mk({ slots: { status: 'active', quantity: 5, tier: 10, interval: 'month', subscriptionId: 'sub_slot', itemId: 'si_1' } });
    let upd = null; let current = plans.PLANS.recruiter_tier10_monthly;
    const keyOf = (id) => Object.values(plans.PLANS).find((p) => 'p_' + p.key === id);
    const stripe = { prices: { list: async ({ lookup_keys }) => ({ data: [{ id: 'p_' + lookup_keys[0] }] }) },
      subscriptions: { update: async (id, p) => { upd = { id, p }; if (p.items) current = keyOf(p.items[0].price); const plan = current;
        return { id, status: 'active', cancel_at_period_end: Boolean(p.cancel_at_period_end), current_period_end: 1800000000, items: { data: [{ id: 'si_1', quantity: 1, price: { lookup_key: plan.key } }] } }; } } };
    await assert.rejects(addons.setTier({ stripe, recruiter: r, tier: 5, openCount: 7, baseUrl: '' }), (e) => e.code === 'in_use');
    await addons.setTier({ stripe, recruiter: r, tier: 25, interval: 'year', openCount: 7, baseUrl: '' });
    assert.strictEqual(upd.id, 'sub_slot'); assert.deepStrictEqual([upd.p.items[0].id, upd.p.items[0].price, upd.p.items[0].quantity], ['si_1', 'p_precheckd_recruiter_tier25_annual', 1]);
    assert.deepStrictEqual([r.billing.slots.tier, r.billing.slots.interval, r.billing.slots.quantity], [25, 'year', 20]);
    assert.strictEqual(membership.openLimit(r), 25);
    await addons.setTier({ stripe, recruiter: r, tier: 5, openCount: 3, baseUrl: '' });
    assert.strictEqual(upd.p.cancel_at_period_end, true);
    assert.strictEqual(r.billing.slots.cancelAtPeriodEnd, true); assert.ok(r.billing.slots.currentPeriodEnd instanceof Date);
    assert.strictEqual(membership.openLimit(r), 25); // still theirs until the period they paid for ends
  });
  await t('a subscription on the old per-slot price keeps counting by quantity and shows no tier', async () => {
    const b = {};
    addons.applySlotSubscription(b, { id: 'sub_old', status: 'active', items: { data: [{ id: 'si_o', quantity: 3, price: { lookup_key: 'precheckd_recruiter_slot' } }] } });
    assert.deepStrictEqual([b.slots.quantity, b.slots.tier, b.slots.interval], [3, null, null]);
  });

  await t('old credit packs can still be turned into credits once; packs cannot be bought any more', async () => {
    assert.strictEqual(addons.startPackCheckout, undefined);
    const r = mk(); const session = { id: 'cs_1', payment_status: 'paid', metadata: { kind: 'credit_pack', packs: '2' } };
    assert.strictEqual(addons.fulfillPack(r, session), true); assert.strictEqual(r.billing.testCreditsPurchased, 6);
    assert.strictEqual(addons.fulfillPack(r, session), false); assert.strictEqual(r.billing.testCreditsPurchased, 6);
    assert.strictEqual(addons.fulfillPack(mk(), { id: 'cs_2', payment_status: 'unpaid', metadata: { kind: 'credit_pack', packs: '1' } }), false);
  });

  // ---- through the webhook
  const events = new Map();
  BillingEvent.create = async (d) => { if (events.has(d.eventId)) { const e = new Error('dup'); e.code = 11000; throw e; } events.set(d.eventId, d); return d; };
  BillingEvent.updateOne = async () => {}; BillingEvent.deleteOne = async (q) => { events.delete(q.eventId); };
  const rec = mk(); Recruiter.findById = async (id) => (id === 'r1' ? rec : null); Recruiter.findOne = async (q) => (q['billing.customerId'] === 'cus_1' ? rec : null);
  Candidate.findOne = async () => null; Candidate.findById = async () => null;
  const ev = (id, type, object) => ({ id, type, data: { object } });
  const slotSub = (o) => Object.assign({ id: 'sub_slot', customer: 'cus_1', status: 'active', items: { data: [{ id: 'si_9', quantity: 1, price: { lookup_key: 'precheckd_recruiter_tier10_monthly' } }] }, metadata: { ownerType: 'recruiter', ownerId: 'r1', kind: 'slots' } }, o);

  await t('webhook: a paid pack adds credits once; a repeated event is skipped', async () => {
    const e = ev('w1', 'checkout.session.completed', { id: 'cs_9', mode: 'payment', payment_status: 'paid', customer: 'cus_1', metadata: { ownerType: 'recruiter', ownerId: 'r1', kind: 'credit_pack', packs: '1' } });
    await webhook.handleEvent(e, { stripe: {}, now });
    assert.strictEqual(rec.billing.testCreditsPurchased, 3);
    assert.strictEqual((await webhook.handleEvent(e, { stripe: {}, now })).duplicate, true);
    // the same session seen again under a different event id (page return + webhook) still adds nothing
    await webhook.handleEvent(ev('w1b', 'checkout.session.completed', { id: 'cs_9', mode: 'payment', payment_status: 'paid', customer: 'cus_1', metadata: { ownerType: 'recruiter', ownerId: 'r1', kind: 'credit_pack', packs: '1' } }), { stripe: {}, now });
    assert.strictEqual(rec.billing.testCreditsPurchased, 3);
  });
  await t('webhook: the tier subscription sets the open-posting tier and never touches the membership', async () => {
    await webhook.handleEvent(ev('w2', 'customer.subscription.updated', slotSub({})), { stripe: {}, now });
    assert.strictEqual(rec.billing.slots.quantity, 5); assert.strictEqual(rec.billing.slots.tier, 10); assert.strictEqual(rec.billing.slots.status, 'active');
    assert.strictEqual(rec.billing.subscriptionId, 'sub_main'); assert.strictEqual(rec.billing.status, 'active');
    // a failed slot invoice must not put the membership into grace
    await webhook.handleEvent(ev('w3', 'invoice.payment_failed', { subscription: 'sub_slot', customer: 'cus_1' }), { stripe: {}, now });
    assert.strictEqual(rec.billing.status, 'active'); assert.strictEqual(rec.billing.graceUntil || null, null);
    await webhook.handleEvent(ev('w4', 'customer.subscription.deleted', slotSub({ status: 'canceled' })), { stripe: {}, now });
    assert.strictEqual(rec.billing.slots.quantity, 0);
    assert.deepStrictEqual(sentEmails, []); // buying add-ons never sends a "welcome" or any membership email
  });
  await t('webhook: when the membership ends, the paid slots add-on is cancelled too', async () => {
    rec.billing.slots = { status: 'active', quantity: 2, subscriptionId: 'sub_slot', itemId: 'si_9' };
    let cancelled = null;
    const stripe = { subscriptions: { cancel: async (id) => { cancelled = id; } } };
    await webhook.handleEvent(ev('w5', 'customer.subscription.deleted', { id: 'sub_main', customer: 'cus_1', status: 'canceled', cancel_at_period_end: false, items: { data: [] }, metadata: { ownerType: 'recruiter', ownerId: 'r1' } }), { stripe, now });
    assert.strictEqual(rec.billing.status, 'canceled'); assert.strictEqual(cancelled, 'sub_slot');
    assert.deepStrictEqual(sentEmails, ['Your PreCheckd membership has ended']);
  });

  // ---- spending credits
  await t('credits: the monthly allowance is spent first, then bought credits, and a released request gives its credit back', async () => {
    process.env.TEST_CREDITS_PER_MONTH = '3';
    const month = testRequests.monthOf();
    let rows = [];
    TestRequest.find = () => ({ then: (f) => f([]), sort: async () => [] }); // expireOverdue finds nothing
    TestRequest.countDocuments = async (q) => rows.filter((r) => r.recruiterId === 'r9' && (!q.month || r.month === q.month) && q.status.$in.includes(r.status)
      && (q.paidCredit === true ? r.paidCredit === true : q.paidCredit ? !r.paidCredit : true)).length;
    const r = { _id: 'r9', billing: { testCreditsPurchased: 3 }, testCreditBonus: {} };
    let c = await testRequests.credits(r);
    assert.deepStrictEqual([c.left, c.monthlyLeft, c.boughtLeft, c.total], [6, 3, 3, 6]);
    rows = [{ recruiterId: 'r9', month, status: 'sent', paidCredit: false }, { recruiterId: 'r9', month, status: 'sent', paidCredit: false }, { recruiterId: 'r9', month, status: 'completed', paidCredit: false }];
    c = await testRequests.credits(r);
    assert.deepStrictEqual([c.left, c.monthlyLeft, c.boughtLeft], [3, 0, 3]); // allowance gone, bought untouched
    rows.push({ recruiterId: 'r9', month, status: 'sent', paidCredit: true });
    c = await testRequests.credits(r);
    assert.deepStrictEqual([c.left, c.boughtLeft, c.used, c.total], [2, 2, 4, 6]);
    rows[3].status = 'declined'; // released: the bought credit returns
    c = await testRequests.credits(r);
    assert.strictEqual(c.boughtLeft, 3);
    // last month's bought credit that was spent stays spent; next month the allowance refills
    rows = [{ recruiterId: 'r9', month: '2026-10', status: 'completed', paidCredit: true }];
    c = await testRequests.credits(r);
    assert.deepStrictEqual([c.monthlyLeft, c.boughtLeft], [3, 2]);
  });

  await t('credits granted by hand count like bought ones: never expire, spent after the monthly allowance', async () => {
    TestRequest.countDocuments = async () => 0;
    const r = { _id: 'r8', billing: { testCreditsGranted: 4, testCreditsPurchased: 3 }, testCreditBonus: {} };
    const c = await testRequests.credits(r);
    assert.deepStrictEqual([c.left, c.monthlyLeft, c.boughtLeft], [10, 3, 7]);
  });

  console.log(`${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
