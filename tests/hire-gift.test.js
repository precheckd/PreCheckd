// Run: RESEND_API_KEY=re_test node tests/hire-gift.test.js
// The hire gift: who qualifies, the dates and Stripe settings, the candidate's yes/no, keeping, and the reminders.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.MOCK_EMAIL = 'true';
process.env.APP_BASE_URL = 'https://example.test';
const assert = require('assert');
const crypto = require('crypto');
const Candidate = require('../src/models/Candidate');
const Recruiter = require('../src/models/Recruiter');
const JobPosting = require('../src/models/JobPosting');
const billingConfig = require('../src/config/billing');
const gift = require('../src/services/hireGift');

let n = 0; let failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } }
const DAY = 86400000;
const now = new Date('2026-12-10T15:00:00Z'); // 10:00 ET
billingConfig.enabled = () => true;

const rec = (x = {}) => ({ email: 'rec@firm.test', isActive: true, isSuspended: false, isPhoneVerified: true, isIdentityVerified: true, emailVerifiedAt: new Date(), facialRecognitionVerifiedAt: new Date(), membership: { state: 'active' }, billing: { status: 'active' }, ...x });
const cand = (x = {}) => ({ _id: 'c1', email: 'ann@home.test', isIdentityVerified: true, isPhoneVerified: true, emailVerifiedAt: new Date(), billing: { status: 'active', subscriptionId: 'sub_1', currentPeriodEnd: new Date(now.getTime() + 10 * DAY), hireGift: {} }, ...x });
// membership.isMember decides "paid up" for the recruiter; make the stub recruiter pass it the way real ones do.
const membership = require('../src/services/membership');
const realIsMember = membership.isMember; membership.isMember = (r) => !r.__unpaid;

(async () => {
  await t('a verified recruiter and verified paying candidate qualify', () => assert.strictEqual(gift.eligibility({ candidate: cand(), recruiter: rec(), now }).ok, true));
  await t('each missing piece blocks it with its own reason', () => {
    const why = (c, r) => gift.eligibility({ candidate: c, recruiter: r, now }).reason;
    assert.strictEqual(why(cand(), rec({ isIdentityVerified: false })), 'recruiter_not_verified');
    assert.strictEqual(why(cand(), rec({ isSuspended: true })), 'recruiter_not_verified');
    assert.strictEqual(why(cand(), rec({ __unpaid: true })), 'recruiter_not_verified');
    assert.strictEqual(why(cand({ isPhoneVerified: false }), rec()), 'candidate_not_verified');
    assert.strictEqual(why(cand({ email: 'REC@firm.test' }), rec()), 'same_person');
    assert.strictEqual(why(cand({ billing: { status: 'active', subscriptionId: 's', hireGift: { status: 'ended' } } }), rec()), 'already_gifted');
    assert.strictEqual(why(cand({ billing: { status: 'lapsed', hireGift: {} } }), rec()), 'no_subscription');
  });
  await t('billing off means no gift', () => { billingConfig.enabled = () => false; assert.strictEqual(gift.eligibility({ candidate: cand(), recruiter: rec(), now }).reason, 'billing_off'); billingConfig.enabled = () => true; });

  await t('the gift starts after what they already paid for, six months long, ending an hour early for cancel', () => {
    const d = gift.giftDates({ currentPeriodEnd: new Date('2026-12-20T00:00:00Z') }, now);
    assert.strictEqual(d.endsAt.toISOString(), '2027-06-20T00:00:00.000Z');
    assert.strictEqual(d.endsAt - d.cancelAt, 3600000);
    const past = gift.giftDates({ currentPeriodEnd: new Date('2026-11-01T00:00:00Z') }, now);
    assert.strictEqual(past.endsAt.toISOString(), '2027-06-10T15:00:00.000Z');
    const p = gift.stripeParams(d);
    assert.strictEqual(p.proration_behavior, 'none'); assert.strictEqual(p.trial_end, Math.floor(d.endsAt / 1000));
  });

  // ---- answer() with stubbed models ----
  const token = 'tok123';
  function setup(over = {}) {
    const hire = { source: 'precheckd', applicationId: 'a1', candidateId: 'c1', ackTokenHash: gift.hash(token), ackSentAt: now, candidateAnswer: null, giftStatus: null };
    const posting = { _id: 'p1', title: 'Engineer', hiringCompany: 'Acme', recruiterId: 'r1', outcome: { hires: [hire] }, saved: 0, async save() { this.saved++; } };
    const c = cand(over.cand || {});
    const calls = { claim: 0, stripe: [], alerts: [], applied: 0 };
    JobPosting.find = async () => [posting];
    Candidate.findById = async () => Object.assign(c, { async save() { calls.applied++; } });
    Recruiter.findById = async () => rec(over.rec || {});
    Candidate.updateOne = async (q, u) => { if (u.$set && u.$set['billing.hireGift'] && u.$set['billing.hireGift'].status === 'active') calls.claim++; return { modifiedCount: over.claimLost ? 0 : 1 }; };
    const stripe = { subscriptions: { update: async (id, p) => { if (over.stripeFails) throw new Error('boom'); calls.stripe.push([id, p]); return { id, status: 'trialing', items: { data: [] }, current_period_end: 0 }; } } };
    const alert = async (a) => { calls.alerts.push(a.subject); };
    return { hire, posting, c, calls, stripe, alert };
  }
  const realApply = require('../src/services/billingSync').applySubscription;
  require('../src/services/billingSync').applySubscription = () => {};

  await t('a bad token finds nothing', async () => { setup(); assert.strictEqual((await gift.answer('nope', null, { now })).found, false); });
  await t('looking tells the page to ask, and says whether the gift is on offer', async () => {
    setup(); const r = await gift.answer(token, null, { now });
    assert(r.needsAnswer && r.giftOffered);
    setup({ rec: { isIdentityVerified: false } }); assert.strictEqual((await gift.answer(token, null, { now })).giftOffered, false);
  });
  await t('yes grants the gift once and talks to Stripe with trial_end and cancel_at', async () => {
    const s = setup(); const r = await gift.answer(token, 'yes', { now, stripe: s.stripe, alert: s.alert });
    assert.strictEqual(r.gift, 'granted'); assert.strictEqual(s.calls.claim, 1);
    assert.strictEqual(s.calls.stripe.length, 1); assert.strictEqual(s.calls.stripe[0][0], 'sub_1');
    assert(s.calls.stripe[0][1].cancel_at && s.calls.stripe[0][1].trial_end);
    assert.strictEqual(s.hire.candidateAnswer, 'yes'); assert.strictEqual(s.hire.giftStatus, 'granted');
    assert(s.calls.alerts.includes('Hire gift given'));
    const again = await gift.answer(token, 'yes', { now, stripe: s.stripe, alert: s.alert });
    assert(again.already); assert.strictEqual(s.calls.stripe.length, 1, 'a second click must not grant again');
  });
  await t('yes from an unverified recruiter confirms the hire but gives no gift', async () => {
    const s = setup({ rec: { isPhoneVerified: false } }); const r = await gift.answer(token, 'yes', { now, stripe: s.stripe, alert: s.alert });
    assert.strictEqual(r.gift, 'recruiter_not_verified'); assert.strictEqual(s.calls.stripe.length, 0);
  });
  await t('losing the one-gift race grants nothing', async () => {
    const s = setup({ claimLost: true }); const r = await gift.answer(token, 'yes', { now, stripe: s.stripe, alert: s.alert });
    assert.strictEqual(r.gift, 'already_gifted'); assert.strictEqual(s.calls.stripe.length, 0);
  });
  await t('a Stripe error gives nothing, rolls the claim back and alerts staff', async () => {
    const s = setup({ stripeFails: true }); const r = await gift.answer(token, 'yes', { now, stripe: s.stripe, alert: s.alert });
    assert.strictEqual(r.gift, 'stripe_error'); assert(s.calls.alerts.includes('Hire gift failed'));
  });
  await t('no flags the posting and alerts staff, no gift', async () => {
    const s = setup(); const r = await gift.answer(token, 'no', { now, stripe: s.stripe, alert: s.alert });
    assert.strictEqual(r.status, 'no'); assert.strictEqual(s.posting.reviewFlag, 'hire_denied'); assert.strictEqual(s.calls.stripe.length, 0);
    assert(s.calls.alerts.includes('A reported hire was denied'));
  });
  await t('an old link has expired', async () => { setup(); const r = await gift.answer(token, 'yes', { now: new Date(now.getTime() + 61 * DAY) }); assert.strictEqual(r.status, 'expired'); });

  await t('keep clears the cancel date; nothing to keep without a running gift', async () => {
    let sent; Candidate.updateOne = async () => ({ modifiedCount: 1 });
    const stripe = { subscriptions: { update: async (id, p) => { sent = [id, p]; } } };
    await gift.keep({ candidate: cand({ billing: { subscriptionId: 'sub_1', hireGift: { status: 'active' } } }), stripe });
    assert.deepStrictEqual(sent, ['sub_1', { cancel_at: '' }]);
    await assert.rejects(() => gift.keep({ candidate: cand(), stripe }), /No gift/);
  });

  await t('reminders: 14 days then 3 days, once each; none after it ends or once sent', () => {
    const g = (days, x = {}) => ({ status: 'active', endsAt: new Date(now.getTime() + days * DAY), ...x });
    assert.strictEqual(gift.reminderDue(g(20), now), null);
    assert.strictEqual(gift.reminderDue(g(13.5), now), 14);
    assert.strictEqual(gift.reminderDue(g(13.5, { remind14At: now }), now), null);
    assert.strictEqual(gift.reminderDue(g(2.5), now), 3);
    assert.strictEqual(gift.reminderDue(g(2.5, { remind3At: now }), now), null);
    assert.strictEqual(gift.reminderDue(g(-1), now), null);
    assert.strictEqual(gift.reminderDue({ status: 'kept', endsAt: g(2).endsAt }, now), null);
  });
  await t('the reminder job sends in daytime, skips at night, and marks ended gifts', async () => {
    const c = { _id: 'c1', email: 'a@b.test', emailVerifiedAt: new Date(), billing: { hireGift: { status: 'active', endsAt: new Date(now.getTime() + 2 * DAY) } } };
    const ended = { _id: 'c2', email: 'x@y.test', emailVerifiedAt: new Date(), billing: { hireGift: { status: 'active', endsAt: new Date(now.getTime() - DAY) } } };
    Candidate.find = async () => [c, ended]; const ups = [];
    Candidate.updateOne = async (q, u) => { ups.push(u.$set); return { modifiedCount: 1 }; };
    let sent = 0; const r = await gift.runGiftReminders({ now, sendEmail: async () => { sent++; } });
    assert.strictEqual(sent, 1); assert.strictEqual(r.sent, 1); assert.strictEqual(r.ended, 1);
    assert(ups.some((u) => u['billing.hireGift.remind3At']) && ups.some((u) => u['billing.hireGift.status'] === 'ended'));
    sent = 0; const night = await gift.runGiftReminders({ now: new Date('2026-12-10T07:00:00Z'), sendEmail: async () => { sent++; } });
    assert.strictEqual(sent, 0); assert.strictEqual(night.sent, 0);
  });

  require('../src/services/billingSync').applySubscription = realApply; membership.isMember = realIsMember;
  console.log(`\n${n} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
})();
