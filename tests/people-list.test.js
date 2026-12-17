// Run: node tests/people-list.test.js
// The admin People page: every candidate and recruiter in one list, with search and filters, staff tests and
// fraud-report stubs hidden by default (and clearly labeled when shown), paging, and a link from the dashboard.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const ejs = require('ejs');
const fs = require('fs');
const path = require('path');
const pl = require('../src/services/peopleList');
const nm = require('../src/services/newMembers');

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

const NOW = new Date('2026-12-17T16:00:00Z');
const hoursAgo = (h) => new Date(NOW.getTime() - h * 3600000);
const cand = (o = {}) => Object.assign({ _id: 'c1', firstName: 'John', lastName: 'Racine', email: 'jracine690@aol.com', createdAt: hoursAgo(150), billing: {} }, o);
const rec = (o = {}) => Object.assign({ _id: 'r1', firstName: 'Pat', lastName: 'Lee', email: 'pat@acme.io', company: 'Acme', createdAt: hoursAgo(2), billing: {} }, o);
const fakeModel = (docs) => ({ find() { return { select() { return this; }, sort() { return this; }, limit() { return this; }, lean: async () => docs }; } });
const IGN = ['@precheckd.com'];
const load = (cands, recs, opts = {}) => pl.listPeople(opts, { now: NOW, Candidate: fakeModel(cands), Recruiter: fakeModel(recs), ignore: IGN });

(async () => {
  await t('everyone shows newest first, candidates and recruiters together', async () => {
    const r = await load([cand()], [rec()]);
    assert.deepStrictEqual(r.rows.map((x) => x.kind), ['recruiter', 'candidate']);
    assert.strictEqual(r.total, 2); assert.strictEqual(r.counts.candidates, 1); assert.strictEqual(r.counts.recruiters, 1);
  });

  await t('staff tests and fraud-report stubs are hidden by default and counted', async () => {
    const r = await load([cand()], [rec({ _id: 'r2', email: 'kent@precheckd.com' }), rec({ _id: 'r3', email: 'stub@x.com', accountTier: 'unverified_claim' })]);
    assert.strictEqual(r.total, 1); assert.strictEqual(r.hiddenCount, 2);
  });

  await t('showing hidden accounts labels them', async () => {
    const r = await load([], [rec({ _id: 'r2', email: 'kent@precheckd.com' }), rec({ _id: 'r3', email: 'stub@x.com', accountTier: 'unverified_claim' }), rec({ _id: 'r4', email: 'v@y.com', accountTier: 'viewer' })], { showHidden: true });
    const byId = Object.fromEntries(r.rows.map((x) => [x.id, x.label]));
    assert.deepStrictEqual(byId, { r2: 'test', r3: 'claim', r4: 'viewer' });
  });

  await t('viewer accounts are real people and show without the toggle', async () => {
    const r = await load([], [rec({ accountTier: 'viewer' })]);
    assert.strictEqual(r.total, 1); assert.strictEqual(r.rows[0].label, 'viewer');
  });

  await t('search matches name, email and company, ignoring case', async () => {
    const c = [cand(), cand({ _id: 'c2', firstName: 'Ann', lastName: 'Bell', email: 'ann@mail.com' })];
    assert.strictEqual((await load(c, [rec()], { q: 'RACINE' })).total, 1);
    assert.strictEqual((await load(c, [rec()], { q: 'acme' })).total, 1);
    assert.strictEqual((await load(c, [rec()], { q: 'mail.com' })).total, 1);
  });

  await t('kind, status and source filters', async () => {
    const done = { emailVerifiedAt: hoursAgo(1), isPhoneVerified: true, isIdentityVerified: true, billing: { status: 'active' } };
    const c = [cand({ _id: 'c1' }), cand({ _id: 'c2', email: 'b@b.com', source: 'li-dm', ...done })];
    assert.strictEqual((await load(c, [rec()], { kind: 'candidate' })).total, 2);
    assert.strictEqual((await load(c, [rec()], { kind: 'recruiter' })).total, 1);
    assert.strictEqual((await load(c, [rec()], { status: 'stalled' })).total, 1);
    assert.strictEqual((await load(c, [rec()], { status: 'finished' })).total, 1);
    assert.strictEqual((await load(c, [rec()], { status: 'member' })).total, 1);
    assert.strictEqual((await load(c, [rec()], { source: 'li-dm' })).total, 1);
    assert.strictEqual((await load(c, [rec()], { source: 'untagged' })).total, 2);
  });

  await t('results page in sets of 50 and the page number is clamped', async () => {
    const many = Array.from({ length: 120 }, (_, i) => cand({ _id: 'c' + i, email: `p${i}@x.com`, createdAt: hoursAgo(100 + i) }));
    const p1 = await load(many, [], {});
    assert.strictEqual(p1.rows.length, 50); assert.strictEqual(p1.pages, 3);
    const p3 = await load(many, [], { page: 3 }); assert.strictEqual(p3.rows.length, 20);
    const p9 = await load(many, [], { page: 9 }); assert.strictEqual(p9.page, 3);
  });

  await t('the page renders rows, labels and the show/hide link, and the dashboard links to it', async () => {
    const result = await load([cand()], [rec({ _id: 'r2', email: 'kent@precheckd.com' })]);
    const f = { q: '', kind: 'all', status: 'all', source: '', showHidden: false };
    const h = await ejs.renderFile(path.join(__dirname, '../views/internal-people.ejs'), { f, result, newMembersHelpers: nm });
    assert.ok(h.includes('John Racine') && h.includes('jracine690@aol.com') && h.includes('Show them'));
    assert.ok(h.includes('/verify/c1'));
    const shown = await ejs.renderFile(path.join(__dirname, '../views/internal-people.ejs'), { f: { ...f, showHidden: true }, result: await load([cand()], [rec({ _id: 'r2', email: 'kent@precheckd.com' })], { showHidden: true }), newMembersHelpers: nm });
    assert.ok(shown.includes('staff test') && shown.includes('/people/recruiter/r2'));
    const dash = fs.readFileSync(path.join(__dirname, '../views/internal-dashboard.ejs'), 'utf8');
    assert.ok(dash.includes("href: '/people'"));
  });

  await t('the signups chart counts only what New members counts, in Eastern days', async () => {
    // 11pm Eastern Dec 16 is already Dec 17 in UTC; it must land on Dec 16.
    const lateEt = new Date('2026-12-17T04:00:00Z');
    const cands = [cand({ createdAt: new Date('2026-12-11T23:02:00Z') }), cand({ _id: 'c9', email: 'kent@precheckd.com', createdAt: hoursAgo(5) })];
    const recs = [rec({ createdAt: lateEt }), rec({ _id: 'r2', email: 'x@precheckd.com', createdAt: hoursAgo(30) })];
    let recFilter = null;
    const Recruiter = { find(f) { recFilter = f; return { select() { return this; }, limit() { return this; }, lean: async () => recs }; } };
    const s = await nm.signupSeries({ now: NOW, days: 30, Candidate: fakeModel(cands), Recruiter, ignore: IGN });
    assert.strictEqual(s.labels.length, 30); assert.strictEqual(s.labels[29], '2026-12-17');
    assert.strictEqual(s.candidates.reduce((a, b) => a + b, 0), 1, 'the staff test candidate is not counted');
    assert.strictEqual(s.recruiters.reduce((a, b) => a + b, 0), 1, 'the staff test recruiter is not counted');
    assert.strictEqual(s.recruiters[s.labels.indexOf('2026-12-16')], 1, 'a late-evening Eastern signup stays on its Eastern day');
    assert.strictEqual(recFilter.accountTier.$ne, 'unverified_claim', 'fraud-report stubs are left out');
  });

  console.log(`\n${n} passed`);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
