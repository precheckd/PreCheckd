// Run: RESEND_API_KEY=re_test node tests/verification-ready.test.js
// Nobody works on, or contacts anyone for, a profile whose owner has not finished signing up; once they have, a case opens by
// itself for every unverified job and school (newest first), except do-not-contact entries and ones that ever had a case.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const mongoose = require('mongoose');
const ready = require('../src/services/verificationReady');
const auto = require('../src/services/autoCases');
const vc = require('../src/services/verificationCases');
const VerificationCase = require('../src/models/VerificationCase');
const Candidate = require('../src/models/Candidate');
const Message = require('../src/models/Message');
const Notification = require('../src/models/Notification');
const emailService = require('../src/services/emailService');
const internal = require('../src/routes/internal');
require('../src/services/updates').sweepCandidateLater = () => {}; // no database in this test

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

const NOW = new Date('2026-12-14T16:00:00Z');
const done = () => ({ emailVerifiedAt: new Date(), isPhoneVerified: true, isIdentityVerified: true, billing: { status: 'active' }, releaseAuthorization: { version: 1, typedName: 'A B', acceptedAt: new Date() } });
const job = (employer, title, start, end, o = {}) => ({ employerName: employer, jobTitle: title, startDate: start, endDate: end, verified: false, ...o });

(async () => {
  await t('a candidate with every step done is ready; each missing step is named, in signup order', async () => {
    assert.deepStrictEqual(ready.isReady(done()), { ready: true, missing: [] });
    assert.deepStrictEqual(ready.isReady({}).missing, ['email', 'phone', 'ID check', 'membership', 'signed release']);
    assert.deepStrictEqual(ready.isReady({ ...done(), emailVerifiedAt: null }).missing, ['email']);
    assert.deepStrictEqual(ready.isReady({ ...done(), isPhoneVerified: false }).missing, ['phone']);
    assert.deepStrictEqual(ready.isReady({ ...done(), isIdentityVerified: false }).missing, ['ID check']);
    assert.deepStrictEqual(ready.isReady({ ...done(), releaseAuthorization: {} }).missing, ['signed release']);
    assert.deepStrictEqual(ready.isReady(null).ready, false);
  });

  await t('John\'s situation (phone done, nothing else) is not ready', async () => {
    const john = { isPhoneVerified: true, billing: {} };
    const r = ready.isReady(john);
    assert.strictEqual(r.ready, false); assert.deepStrictEqual(r.missing, ['email', 'ID check', 'membership', 'signed release']);
  });

  await t('a membership counts when active or in the payment grace period, not when cancelled, unpaid or never started', async () => {
    ['active', 'past_due'].forEach((s) => assert.strictEqual(ready.isReady({ ...done(), billing: { status: s } }).ready, true, s));
    ['canceled', 'unpaid', 'incomplete', 'none'].forEach((s) => assert.strictEqual(ready.isReady({ ...done(), billing: { status: s } }).ready, false, s));
  });

  await t('the list filter says the same thing as the check', async () => {
    const f = ready.readyFilter();
    assert.deepStrictEqual(f['billing.status'], { $in: ['active', 'past_due'] });
    assert.strictEqual(f.isPhoneVerified, true); assert.strictEqual(f.isIdentityVerified, true);
    assert.deepStrictEqual(f.emailVerifiedAt, { $ne: null }); assert.deepStrictEqual(f['releaseAuthorization.acceptedAt'], { $ne: null });
  });

  await t('the year a job ended, and how old that is', async () => {
    assert.strictEqual(ready.endYear('2014-01 to 2016-05', NOW), 2016);
    assert.strictEqual(ready.endYear('Jun 2019 to present', NOW), 2026);
    assert.strictEqual(ready.endYear('?', NOW), null);
    assert.strictEqual(ready.ageLabel('2014-01 to 2016-05', NOW), 'ended 2016 (10 years ago)');
    assert.strictEqual(ready.ageLabel('2020 to 2025', NOW), 'ended 2025 (1 year ago)');
    assert.strictEqual(ready.ageLabel('2020 to present', NOW), 'current job');
    assert.strictEqual(ready.ageLabel('', NOW), '');
  });

  // ---- the automatic start, with a fake database ----
  const mkCand = (o = {}) => ({
    _id: new mongoose.Types.ObjectId(), firstName: 'Dana', lastName: 'Fox', email: 'dana@example.com', createdAt: new Date('2026-12-11T00:00:00Z'), autoCasesCount: 0,
    ...done(),
    workHistory: [job('Old Co', 'Admin', '2008-01', '2012-01'), job('New Co', 'Lead', '2022-01', 'present'), job('Mid Co', 'Eng', '2014-01', '2019-01'), job('Hold Co', 'Eng', '2013-01', '2014-01', { contactChoice: 'hold' }), job('Done Co', 'Eng', '2012-01', '2013-01', { verified: true })],
    educationHistory: [{ schoolName: 'State U', degree: 'B.S.', graduationDate: '2012-05', verified: false }],
    ...o,
  });
  const fakeCandidate = (list, seen = {}) => ({
    find(filter) { seen.filter = filter; return { sort() { return this; }, limit: async () => list }; },
    async updateOne(q, u) { (seen.updates = seen.updates || []).push({ q, u }); },
  });
  const fakeCases = (existing = []) => ({ async exists(q) { return existing.some((e) => e.subject === q.subject && e.detail === q.detail) ? { _id: 1 } : null; } });
  const fakeVc = (log, fail) => ({ async start(cand, category, index, contact, opts) { if (fail && fail(category, index)) throw Object.assign(new Error('boom'), { code: 'x' }); log.push({ category, index, subject: (cand[category][index].employerName || cand[category][index].schoolName), quiet: Boolean(opts && opts.quietEmail) }); return {}; } });

  await t('a ready candidate gets a case for every unverified job and school, newest first, skipping do-not-contact and verified ones', async () => {
    const log = []; const seen = {};
    const c = mkCand();
    const r = await auto.startReadyCases({ now: NOW, Candidate: fakeCandidate([c], seen), VerificationCase: fakeCases(), vc: fakeVc(log), env: {} });
    assert.deepStrictEqual(log.map((l) => l.subject), ['New Co', 'Mid Co', 'Old Co', 'State U']);
    assert.strictEqual(r.started, 4); assert.strictEqual(r.candidates, 1);
    assert.ok(!log.some((l) => /Hold Co|Done Co/.test(l.subject)));
  });

  await t('only the first case of a batch emails the candidate', async () => {
    const log = [];
    await auto.startReadyCases({ now: NOW, Candidate: fakeCandidate([mkCand()]), VerificationCase: fakeCases(), vc: fakeVc(log), env: {} });
    assert.deepStrictEqual(log.map((l) => l.quiet), [false, true, true, true]);
  });

  await t('an entry that ever had a case (even a closed one) is not started again', async () => {
    const log = [];
    await auto.startReadyCases({ now: NOW, Candidate: fakeCandidate([mkCand()]), VerificationCase: fakeCases([{ subject: 'Mid Co', detail: 'Eng' }]), vc: fakeVc(log), env: {} });
    assert.ok(!log.some((l) => l.subject === 'Mid Co')); assert.strictEqual(log.length, 3);
  });

  await t('the query asks only for finished signups created since the doors opened and with unlooked-at entries', async () => {
    const seen = {};
    await auto.startReadyCases({ now: NOW, Candidate: fakeCandidate([], seen), VerificationCase: fakeCases(), vc: fakeVc([]), env: {} });
    assert.deepStrictEqual(seen.filter['billing.status'], { $in: ['active', 'past_due'] });
    assert.deepStrictEqual(seen.filter.emailVerifiedAt, { $ne: null });
    assert.strictEqual(seen.filter.createdAt.$gte.toISOString().slice(0, 10), '2026-12-08');
    assert.ok(seen.filter.$expr);
    const seen2 = {};
    await auto.startReadyCases({ now: NOW, Candidate: fakeCandidate([], seen2), VerificationCase: fakeCases(), vc: fakeVc([]), env: { AUTO_CASES_SINCE: '2026-12-12' } });
    assert.strictEqual(seen2.filter.createdAt.$gte.toISOString().slice(0, 10), '2026-12-12');
  });

  await t('an unfinished candidate never gets a case, even if one slipped through the query', async () => {
    const log = [];
    const r = await auto.startReadyCases({ now: NOW, Candidate: fakeCandidate([mkCand({ emailVerifiedAt: null })]), VerificationCase: fakeCases(), vc: fakeVc(log), env: {} });
    assert.strictEqual(log.length, 0); assert.strictEqual(r.candidates, 0);
  });

  await t('staff test accounts are left alone and AUTO_CASES=off stops everything', async () => {
    const log = [];
    await auto.startReadyCases({ now: NOW, Candidate: fakeCandidate([mkCand({ email: 'kent+t@precheckd.com' })]), VerificationCase: fakeCases(), vc: fakeVc(log), env: {} });
    assert.strictEqual(log.length, 0);
    const off = await auto.startReadyCases({ now: NOW, Candidate: fakeCandidate([mkCand()]), VerificationCase: fakeCases(), vc: fakeVc(log), env: { AUTO_CASES: 'off' } });
    assert.strictEqual(off.off, true); assert.strictEqual(log.length, 0);
  });

  await t('after a clean run the number of entries looked at is saved; after a failure it is not', async () => {
    const seen = {}; const c = mkCand();
    await auto.startReadyCases({ now: NOW, Candidate: fakeCandidate([c], seen), VerificationCase: fakeCases(), vc: fakeVc([]), env: {} });
    assert.strictEqual(seen.updates[0].u.$set.autoCasesCount, 6);
    const seen2 = {}; const origErr = console.error; console.error = () => {};
    await auto.startReadyCases({ now: NOW, Candidate: fakeCandidate([mkCand()], seen2), VerificationCase: fakeCases(), vc: fakeVc([], (cat, i) => cat === 'workHistory' && i === 2), env: {} });
    console.error = origErr;
    assert.ok(!seen2.updates);
  });

  await t('only a few people are handled per run', async () => {
    const log = []; const many = Array.from({ length: 9 }, (_, i) => mkCand({ email: `p${i}@example.com`, workHistory: [job('Co' + i, 'Eng', '2020-01', '2021-01')], educationHistory: [] }));
    const r = await auto.startReadyCases({ now: NOW, Candidate: fakeCandidate(many), VerificationCase: fakeCases(), vc: fakeVc(log), env: {} });
    assert.strictEqual(r.candidates, 5); assert.strictEqual(log.length, 5);
  });

  // ---- the case start itself: quiet batch emails ----
  const cand = mkCand({ workHistory: [job('Acme', 'Dev', '2020-01', '2022-01', { contactChoice: 'verify_only', manager: { name: 'M', email: 'm@acme.com' } })], educationHistory: [] });
  Candidate.findById = async () => cand;
  Message.create = async () => ({}); Notification.create = async () => ({});
  const notices = []; emailService.sendVerificationNoticeEmail = async (e) => { notices.push(e); }; emailService.sendEmployerVerificationEmail = async () => {};
  VerificationCase.create = async (d) => ({ log: [], ...d, _id: new mongoose.Types.ObjectId(), save: async function () {} });
  VerificationCase.findOne = async () => null;

  await t('a quiet start sends the candidate no "you have a message" email, a normal one does', async () => {
    notices.length = 0;
    await vc.start(cand, 'workHistory', 0, {}, { quietEmail: true });
    assert.strictEqual(notices.length, 0);
    await vc.start(cand, 'workHistory', 0, {});
    assert.strictEqual(notices.length, 1);
  });

  // ---- staff routes ----
  const post = async (path, candidate, body = {}) => {
    const layer = internal.stack.find((l) => l.route && l.route.path === path && l.route.methods.post);
    assert.ok(layer, path + ' route exists');
    Candidate.findById = async () => candidate;
    let to = null; const res = { redirect: (u) => { to = u; }, status() { return this; }, send() {} };
    await layer.route.stack[layer.route.stack.length - 1].handle({ params: { candidateId: String(candidate._id) }, body, session: {} }, res);
    return to;
  };
  const unfinished = () => ({ _id: new mongoose.Types.ObjectId(), isPhoneVerified: true, billing: {}, workHistory: [job('Acme', 'Dev', '2020-01', '2022-01')], educationHistory: [], certifications: [{ name: 'AWS', verified: false }],
    async save() { this.saved = true; }, markModified() {} });

  await t('staff cannot start a case for someone who has not finished signing up', async () => {
    let started = 0; const orig = vc.start; vc.start = async () => { started++; return { _id: 'x' }; };
    const c = unfinished();
    const to = await post('/verify/:candidateId/case', c, { category: 'workHistory', index: '0' });
    vc.start = orig;
    assert.strictEqual(started, 0); assert.ok(to.endsWith('?case=not_ready'), to);
  });

  await t('staff cannot mark an entry verified for someone who has not finished, but can always undo one', async () => {
    const c = unfinished();
    const to = await post('/verify/:candidateId/toggle', c, { category: 'certifications', index: '0' });
    assert.ok(to.endsWith('?case=not_ready'), to); assert.strictEqual(c.certifications[0].verified, false); assert.ok(!c.saved);
    const c2 = unfinished(); c2.certifications[0].verified = true;
    await post('/verify/:candidateId/toggle', c2, { category: 'certifications', index: '0' });
    assert.strictEqual(c2.certifications[0].verified, false); assert.ok(c2.saved);
  });

  await t('a finished candidate can be verified by hand as before', async () => {
    const c = { ...unfinished(), ...done() };
    await post('/verify/:candidateId/toggle', c, { category: 'certifications', index: '0' });
    assert.strictEqual(c.certifications[0].verified, true);
  });

  // ---- the pages ----
  const ejs = require('ejs'); const path = require('path');
  const detail = (c, readiness) => ejs.renderFile(path.join(__dirname, '../views/internal-verify-detail.ejs'),
    { candidate: { ...c, createdAt: new Date(), phone: '1', educationHistory: c.educationHistory || [] }, readiness, caseNotice: null, items: [], kinds: [], outcomes: [], noteMsg: null, noteSaved: false, conductCount: 0, csrfToken: 'x' });

  await t('the detail page of an unfinished candidate says what is missing and offers no way to start or verify', async () => {
    const c = unfinished(); const html = await detail(c, ready.isReady(c));
    assert.ok(html.includes('Not finished signing up') && html.includes('email, ID check, membership, signed release'));
    assert.ok(!html.includes('Start verification case'));
    assert.ok(/disabled[^>]*title="Not finished signing up"/.test(html));
  });

  await t('the detail page of a finished candidate is unchanged: start case and verify buttons work', async () => {
    const c = { ...unfinished(), ...done() }; const html = await detail(c, ready.isReady(c));
    assert.ok(!html.includes('Not finished signing up')); assert.ok(html.includes('Start verification case')); assert.ok(!/disabled/.test(html.replace(/<style[\s\S]*?<\/style>/, '')));
  });

  await t('the case queue shows the dates and how old each job is', async () => {
    const html = await ejs.renderFile(path.join(__dirname, '../views/internal-verification-cases.ejs'), { openDay: 7, conduct: new Set(), closed: [],
      rows: [{ id: 'a', candidateId: 'c', candidate: 'Dana Fox', kind: 'Employment', subject: 'Old Co', detail: 'Admin', dates: '2008-01 to 2012-01', age: 'ended 2012 (14 years ago)', day: 3, status: 'outreach', action: { kind: 'call', label: 'Call today' } }] });
    assert.ok(html.includes('2008-01 to 2012-01') && html.includes('ended 2012 (14 years ago)') && html.includes('<th>Dates</th>'));
  });

  console.log(`\n${n} tests passed`);
})().catch((e) => { console.error(e); process.exit(1); });
