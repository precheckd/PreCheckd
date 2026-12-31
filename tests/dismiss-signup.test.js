// Dismissing a stalled signup: off the list and the 7am email, account untouched, back as soon as they get further.
const assert = require('assert');
const path = require('path');
const ejs = require('ejs');
const nm = require('../src/services/newMembers');
let n = 0;
const t = async (name, fn) => { await fn(); n += 1; console.log('ok  ' + name); };
const now = new Date('2026-12-30T20:00:00Z');
const old = new Date('2026-12-20T20:00:00Z');
const doc = (o) => ({ _id: 'c1', firstName: 'Stu', lastName: 'Stall', email: 's@x.test', createdAt: old, emailVerifiedAt: old, ...o });
const chain = (rows) => ({ select() { return this; }, sort() { return this; }, limit() { return this; }, lean: async () => rows });
const model = (rows) => ({ find: () => chain(rows), findById: async (id) => rows.find((r) => r._id === id) || null, updateOne: async (q, u) => { Object.assign(rows.find((r) => r._id === q._id), u.$set); } });

(async () => {
  const d = doc(); const C = model([d]); const R = model([]);
  const list = () => nm.listNewMembers({ now, Candidate: C, Recruiter: R, ignore: [] });
  const page = async (data) => ejs.renderFile(path.join(__dirname, '../views/internal-dashboard.ejs'), { csrfToken: 'tok', candidateCount: 0, flaggedCount: 0, integrityCount: 0, customTestCount: 0, skillRequestCount: 0, catalogRequestCount: 0, chatGapCount: 0, outsideUsCount: 0, hireReviewCount: 0, verificationCount: 0, verificationOpen: 0, inviteRequestCount: 0, linkedInShareCount: 0, creditRequestCount: 0, disputeAttentionCount: 0, signupChart: { labels: [], recruiters: [], candidates: [] }, trafficChart: null, newMembers: data, newMembersHelpers: nm });
  await t('a stalled signup has a Dismiss button', async () => {
    const html = await page(await list());
    if (process.env.OUT) require('fs').writeFileSync(process.env.OUT, html);
    assert.ok(html.includes('action="/new-members/candidate/c1/dismiss"') && html.includes('value="tok"'));
  });
  await t('dismissing takes it off the list, the count and the email, and still counts the signup', async () => {
    assert.strictEqual(await nm.setDismissed('candidate', 'c1', true, { now, Model: C }), true);
    const data = await list();
    assert.deepStrictEqual([data.rows.length, data.dismissed.length, data.summary.stalled, data.summary.total], [0, 1, 0, 1]);
    assert.ok(!nm.buildDigest(data, now).html.includes('Stu'));
    const html = await page(data);
    if (process.env.OUT) require('fs').writeFileSync(process.env.OUT + '2', html);
    assert.ok(html.includes('1 dismissed') && html.includes('/new-members/candidate/c1/restore') && html.includes('Nothing waiting on you right now.'));
  });
  await t('they come back when they get further', async () => {
    d.isPhoneVerified = true;
    const data = await list();
    assert.deepStrictEqual([data.rows.length, data.dismissed.length, data.summary.stalled], [1, 0, 1]);
  });
  await t('it can be put back by hand', async () => {
    await nm.setDismissed('candidate', 'c1', true, { now, Model: C }); assert.strictEqual((await list()).rows.length, 0);
    await nm.setDismissed('candidate', 'c1', false, { now, Model: C }); assert.strictEqual((await list()).rows.length, 1);
  });
  await t('only stalled signups can be dismissed, and a missing account is ignored', async () => {
    const fresh = model([doc({ createdAt: now })]);
    assert.strictEqual(await nm.setDismissed('candidate', 'c1', true, { now, Model: fresh }), false);
    assert.strictEqual(await nm.setDismissed('candidate', 'zz', true, { now, Model: C }), false);
  });
  console.log(`\n${n} tests passed`);
})().catch((e) => { console.error(e); process.exit(1); });
