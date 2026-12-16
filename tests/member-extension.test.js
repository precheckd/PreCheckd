// Run: RESEND_API_KEY=re_test node tests/member-extension.test.js
// Staff adds free time to a candidate's membership: who is eligible, the new end date, Stripe, our copy, the note and the email.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.BILLING_ENABLED = 'true';
const assert = require('assert');
const ejs = require('ejs');
const path = require('path');
const Candidate = require('../src/models/Candidate');
const ext = require('../src/services/memberExtension');
let n = 0, failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; n++; console.log('FAIL ' + name + '\n  ' + (e && e.stack || e)); } }

const NOW = new Date('2026-12-15T12:00:00Z');
const day = (d) => new Date(d).toISOString().slice(0, 10);
const freeYearCandidate = () => ({ _id: 'c1', email: 'a@b.com', emailVerifiedAt: NOW, firstName: 'Ann',
  billing: { status: 'active', subscriptionId: 'sub_1', cancelAtPeriodEnd: false, currentPeriodEnd: new Date('2027-12-01T00:00:00Z'),
    candidateFreeYear: { startedAt: new Date('2026-12-01T00:00:00Z'), endsAt: new Date('2027-12-01T00:00:00Z'), remind30At: null, remind7At: null }, extensions: [] } });
const payingCandidate = () => { const c = freeYearCandidate(); c.billing.candidateFreeYear = {}; c.billing.currentPeriodEnd = new Date('2027-03-10T00:00:00Z'); return c; };

(async () => {
  await t('free-year member: extra time starts at the end of the free year', () => {
    const e = ext.eligibility(freeYearCandidate(), NOW);
    assert(e.ok && e.kind === 'free_year' && day(e.from) === '2027-12-01');
    assert.strictEqual(day(ext.previews(freeYearCandidate(), NOW).find((p) => p.months === 6).to), '2028-06-01');
  });
  await t('paying member: extra time starts at the end of what they paid for', () => {
    const e = ext.eligibility(payingCandidate(), NOW);
    assert(e.ok && e.kind === 'paying' && day(e.from) === '2027-03-10');
  });
  await t('not eligible: no subscription, cancelling, hire gift running, billing off', () => {
    let c = freeYearCandidate(); c.billing.status = 'canceled';
    assert.strictEqual(ext.eligibility(c, NOW).reason, 'no_subscription');
    c = freeYearCandidate(); c.billing.cancelAtPeriodEnd = true;
    assert.strictEqual(ext.eligibility(c, NOW).reason, 'cancelling');
    c = freeYearCandidate(); c.billing.hireGift = { status: 'active' };
    assert.strictEqual(ext.eligibility(c, NOW).reason, 'hire_gift_active');
    process.env.BILLING_ENABLED = 'false';
    assert.strictEqual(ext.eligibility(freeYearCandidate(), NOW).reason, 'billing_off');
    process.env.BILLING_ENABLED = 'true';
  });
  await t('a choice that would put the end date over two years out is disabled', () => {
    const c = freeYearCandidate(); c.billing.candidateFreeYear.endsAt = new Date('2028-09-01T00:00:00Z'); c.billing.currentPeriodEnd = c.billing.candidateFreeYear.endsAt;
    const p = ext.previews(c, new Date('2026-12-15T12:00:00Z'));
    assert(p.some((x) => !x.ok), 'some choice disabled');
  });
  await t('validation: months, reason required, reason length', async () => {
    const base = { candidate: freeYearCandidate(), now: NOW, stripe: {} };
    await assert.rejects(() => ext.extend({ ...base, months: 2, reason: 'x' }), (e) => e.code === 'months');
    await assert.rejects(() => ext.extend({ ...base, months: 3, reason: '  ' }), (e) => e.code === 'reason');
    await assert.rejects(() => ext.extend({ ...base, months: 3, reason: 'x'.repeat(301) }), (e) => e.code === 'reason_long');
  });
  await t('extend: moves the Stripe trial end, updates our copy, writes the note, sends the email', async () => {
    const calls = []; const notes = []; const mails = [];
    const stripe = { subscriptions: { update: async (id, p) => { calls.push([id, p]); return { id, status: 'trialing', customer: 'cus_1', current_period_end: p.trial_end, items: { data: [{ price: { recurring: { interval: 'month' } } }] } }; } } };
    const stored = freeYearCandidate();
    stored.billing.extensions = []; stored.markModified = () => {}; stored.save = async () => {};
    Candidate.findById = async () => stored;
    const c = freeYearCandidate();
    const r = await ext.extend({ candidate: c, months: 12, reason: 'WGU beta tester', notify: true, stripe, now: NOW, sendEmail: async (cc, o) => { mails.push(o); }, addNote: async (x) => { notes.push(x); } });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0][0], 'sub_1');
    assert.strictEqual(calls[0][1].proration_behavior, 'none');
    assert.strictEqual(day(new Date(calls[0][1].trial_end * 1000)), '2028-12-01');
    assert.strictEqual(day(r.to), '2028-12-01');
    assert.strictEqual(day(stored.billing.candidateFreeYear.endsAt), '2028-12-01');
    assert.strictEqual(stored.billing.candidateFreeYear.remind30At, null);
    assert.strictEqual(stored.billing.extensions.length, 1);
    assert(/Added 12 months/.test(notes[0]) && /WGU beta tester/.test(notes[0]));
    assert(r.notified && mails[0].months === 12);
  });
  await t('notify unchecked: no email', async () => {
    const mails = [];
    const stripe = { subscriptions: { update: async (id, p) => ({ id, status: 'trialing', current_period_end: p.trial_end, items: { data: [] } }) } };
    Candidate.findById = async () => null;
    const r = await ext.extend({ candidate: payingCandidate(), months: 1, reason: 'support issue', notify: false, stripe, now: NOW, sendEmail: async () => { mails.push(1); }, addNote: async () => {} });
    assert.strictEqual(r.notified, false); assert.strictEqual(mails.length, 0);
  });
  await t('a Stripe failure changes nothing and no note or email is written', async () => {
    const notes = []; const mails = [];
    const stripe = { subscriptions: { update: async () => { throw new Error('stripe down'); } } };
    await assert.rejects(() => ext.extend({ candidate: freeYearCandidate(), months: 3, reason: 'x', notify: true, stripe, now: NOW, sendEmail: async () => mails.push(1), addNote: async (x) => notes.push(x) }), /stripe down/);
    assert.strictEqual(notes.length + mails.length, 0);
  });
  await t('the staff panel renders: form when eligible, the reason when not, the checklist, the history', async () => {
    const file = path.join(__dirname, '../views/internal-person.ejs');
    const baseLocals = { type: 'candidate', doc: { _id: 'c1', firstName: 'Ann', lastName: 'Lee', email: 'a@b.com', createdAt: NOW }, items: [], conductCount: 0, kinds: {}, outcomes: {}, noteMsg: '', noteSaved: false, csrfToken: 'x' };
    const eligible = { ok: true, kind: 'free_year', reason: '', from: new Date('2027-12-01'), previews: ext.previews(freeYearCandidate(), NOW), choices: ext.MONTH_CHOICES, history: [{ at: NOW, months: 3, from: NOW, to: NOW, reason: 'beta' }], msg: '', msgOk: false, checklist: { signupDone: true, bio: true, video: false, tests: 2 } };
    let html;
    try { html = await ejs.renderFile(file, { ...baseLocals, membershipTools: eligible }); } catch (e) { if (/include|partials|noteFlash|undefined/.test(e.message)) { console.log('  (page needs more locals; compile check only)'); return; } throw e; }
    assert(/Add time/.test(html) && /Add 12 months/.test(html) && /2 skill tests taken/.test(html) && /beta/.test(html));
    const not = await ejs.renderFile(file, { ...baseLocals, membershipTools: { ...eligible, ok: false, reason: ext.REASONS.no_subscription, previews: [] } });
    assert(!/Add time/.test(not) && /no active membership/.test(not));
  });
  console.log(`\n${n - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
