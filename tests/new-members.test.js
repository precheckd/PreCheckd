// Run: node tests/new-members.test.js
// The admin "New members" panel and the 7am email: every account shows, with how far it got, new in 24 hours and
// stalled flags, staff test accounts left out, claim accounts left out, the email sends once a day, and the charts
// load from our own site instead of an outside one.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const ejs = require('ejs');
const fs = require('fs');
const path = require('path');
const nm = require('../src/services/newMembers');

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

const NOW = new Date('2026-12-14T16:00:00Z'); // 11am Eastern
const hoursAgo = (h) => new Date(NOW.getTime() - h * 3600000);
const cand = (o = {}) => Object.assign({ _id: 'c1', firstName: 'John', lastName: 'Racine', email: 'jracine690@aol.com', createdAt: hoursAgo(60), billing: {} }, o);
const rec = (o = {}) => Object.assign({ _id: 'r1', firstName: 'Pat', lastName: 'Lee', email: 'pat@acme.io', company: 'Acme', createdAt: hoursAgo(2), billing: {} }, o);

// A chainable stand-in for a Mongoose query that records the filter it was given.
const fakeModel = (docs, seen) => ({ find(filter) { if (seen) seen.push(filter); return { select() { return this; }, sort() { return this; }, limit() { return this; }, lean: async () => docs }; } });

(async () => {
  await t('an account with nothing done shows as account created only, stalled after a day', async () => {
    const r = nm.describeMember('candidate', cand(), NOW);
    assert.strictEqual(r.stage, 'Account created only');
    assert.strictEqual(r.nextStep, 'Email');
    assert.strictEqual(r.stalled, true); assert.strictEqual(r.isNew, false); assert.strictEqual(r.complete, false);
    assert.strictEqual(r.link, '/verify/c1');
  });

  await t('someone who joined in the last 24 hours is new, not stalled', async () => {
    const r = nm.describeMember('candidate', cand({ createdAt: hoursAgo(5) }), NOW);
    assert.strictEqual(r.isNew, true); assert.strictEqual(r.stalled, false);
    const edge = nm.describeMember('candidate', cand({ createdAt: hoursAgo(24) }), NOW);
    assert.strictEqual(edge.isNew, false); assert.strictEqual(edge.stalled, true);
  });

  await t('the stage names the furthest step reached and what is next', async () => {
    const r = nm.describeMember('candidate', cand({ emailVerifiedAt: hoursAgo(50), isPhoneVerified: true }), NOW);
    assert.strictEqual(r.stage, 'Got as far as: Phone');
    assert.strictEqual(r.nextStep, 'ID');
    assert.deepStrictEqual(r.steps.map((s) => s.done), [true, true, false, false]);
  });

  await t('a candidate on the free year with every step done is complete and not stalled', async () => {
    const r = nm.describeMember('candidate', cand({ emailVerifiedAt: hoursAgo(50), isPhoneVerified: true, isIdentityVerified: true, billing: { status: 'active', candidateFreeYear: { startedAt: hoursAgo(40) } } }), NOW);
    assert.strictEqual(r.complete, true); assert.strictEqual(r.stalled, false);
    assert.strictEqual(r.stage, 'Free year started'); assert.strictEqual(r.membership, 'Free year');
  });

  await t('a paying member is labelled Member, and a lapsed one is not counted as a member', async () => {
    const paid = nm.describeMember('candidate', cand({ emailVerifiedAt: hoursAgo(50), isPhoneVerified: true, isIdentityVerified: true, billing: { status: 'active' } }), NOW);
    assert.strictEqual(paid.stage, 'Member'); assert.strictEqual(paid.membership, 'Paid');
    const gone = nm.describeMember('candidate', cand({ billing: { status: 'canceled' } }), NOW);
    assert.strictEqual(gone.membership, null);
  });

  await t('a recruiter needs the ID and the face check before the ID step counts', async () => {
    const half = nm.describeMember('recruiter', rec({ isIdentityVerified: true }), NOW);
    assert.strictEqual(half.steps[2].done, false);
    const both = nm.describeMember('recruiter', rec({ isIdentityVerified: true, facialRecognitionVerifiedAt: hoursAgo(1) }), NOW);
    assert.strictEqual(both.steps[2].done, true);
    assert.strictEqual(both.link, '/people/recruiter/r1'); assert.strictEqual(both.company, 'Acme');
  });

  await t('a recruiter on the invite free year is labelled Free year', async () => {
    const r = nm.describeMember('recruiter', rec({ billing: { status: 'active', freeYear: { startedAt: hoursAgo(1) } } }), NOW);
    assert.strictEqual(r.membership, 'Free year');
  });

  await t('staff test accounts are ignored by default and the list can be changed', async () => {
    assert.strictEqual(nm.isIgnored('kent+test@precheckd.com'), true);
    assert.strictEqual(nm.isIgnored('jracine690@aol.com'), false);
    assert.deepStrictEqual(nm.ignoreList({ NEW_MEMBERS_IGNORE: 'a@x.com, @test.dev' }), ['a@x.com', '@test.dev']);
    assert.strictEqual(nm.isIgnored('a@x.com', ['a@x.com']), true);
    assert.strictEqual(nm.isIgnored('b@test.dev', ['@test.dev']), true);
    assert.deepStrictEqual(nm.ignoreList({ NEW_MEMBERS_IGNORE: '' }), []);
  });

  await t('the list merges candidates and recruiters newest first, drops test accounts, and skips claim accounts in the query', async () => {
    const seen = [];
    const out = await nm.listNewMembers({
      now: NOW,
      Candidate: fakeModel([cand({ _id: 'c1' }), cand({ _id: 'c2', email: 'me@precheckd.com', createdAt: hoursAgo(1) })], seen),
      Recruiter: fakeModel([rec({ _id: 'r1', createdAt: hoursAgo(3) })], seen),
      ignore: nm.ignoreList({}),
    });
    assert.deepStrictEqual(out.rows.map((r) => r.id), ['r1', 'c1']);
    assert.deepStrictEqual(seen[1].accountTier, { $ne: 'unverified_claim' });
    assert.strictEqual(out.summary.total, 2); assert.strictEqual(out.summary.new24h, 1);
    assert.strictEqual(out.summary.stalled, 1); assert.strictEqual(out.summary.members, 0);
  });

  await t('the list is capped at the limit but the counts cover everyone', async () => {
    const many = Array.from({ length: 40 }, (_, i) => cand({ _id: 'c' + i, email: `u${i}@x.com`, createdAt: hoursAgo(i + 1) }));
    const out = await nm.listNewMembers({ now: NOW, limit: 25, Candidate: fakeModel(many), Recruiter: fakeModel([]) });
    assert.strictEqual(out.rows.length, 25); assert.strictEqual(out.summary.total, 40);
  });

  await t('ago reads in minutes, hours and days', async () => {
    assert.strictEqual(nm.ago(hoursAgo(0.5), NOW), '30 min ago');
    assert.strictEqual(nm.ago(hoursAgo(5), NOW), '5 hours ago');
    assert.strictEqual(nm.ago(hoursAgo(72), NOW), '3 days ago');
  });

  await t('the email subject carries the numbers and the body lists new and stalled people with links, escaped', async () => {
    const data = await nm.listNewMembers({ now: NOW, Candidate: fakeModel([cand({ firstName: '<b>John</b>' })]), Recruiter: fakeModel([rec()]) });
    const mail = nm.buildDigest(data, NOW, 'https://admin.example');
    assert.strictEqual(mail.subject, 'PreCheckd: 1 new signup, 0 members so far, 1 stalled');
    assert.ok(mail.html.includes('NEW') && mail.html.includes('STALLED'));
    assert.ok(mail.html.includes('https://admin.example/verify/c1') && mail.html.includes('https://admin.example/people/recruiter/r1'));
    assert.ok(!mail.html.includes('<b>John</b>') && mail.html.includes('&lt;b&gt;John&lt;/b&gt;'));
    assert.ok(mail.html.includes('untagged'));
  });

  await t('a quiet day still produces an email saying so', async () => {
    const mail = nm.buildDigest({ rows: [], summary: { total: 0, new24h: 0, members: 0, stalled: 0 } }, NOW, 'https://admin.example');
    assert.strictEqual(mail.subject, 'PreCheckd: 0 new signups, 0 members so far, 0 stalled');
    assert.ok(mail.html.includes('Nobody new and nobody stalled'));
  });

  await t('the daily email waits until 7am Eastern', async () => {
    let sent = 0;
    const r = await nm.runNewMembersDigest({ now: new Date('2026-12-14T10:00:00Z'), send: async () => { sent++; }, claim: async () => true, list: async () => ({ rows: [], summary: { total: 0, new24h: 0, members: 0, stalled: 0 } }) });
    assert.strictEqual(r.sent, 0); assert.strictEqual(sent, 0);
  });

  await t('the daily email goes out once: a second claim for the same day sends nothing', async () => {
    const claimed = new Set(); const mails = [];
    const opts = {
      now: new Date('2026-12-14T13:00:00Z'),
      send: async (m) => { mails.push(m); },
      claim: async (d) => { if (claimed.has(d)) return false; claimed.add(d); return true; },
      list: async () => ({ rows: [], summary: { total: 0, new24h: 0, members: 0, stalled: 0 } }),
    };
    assert.strictEqual((await nm.runNewMembersDigest(opts)).sent, 1);
    assert.strictEqual((await nm.runNewMembersDigest(opts)).sent, 0);
    assert.strictEqual(mails.length, 1); assert.ok([...claimed][0] === '2026-12-14');
  });

  await t('the admin home shows the panel with new and stalled flags, source and steps', async () => {
    const data = await nm.listNewMembers({ now: NOW, Candidate: fakeModel([cand({ source: 'li-dm' })]), Recruiter: fakeModel([rec()]) });
    const html = await ejs.renderFile(path.join(__dirname, '../views/internal-dashboard.ejs'), dashLocals({ newMembers: data }));
    assert.ok(html.includes('id="new-members"'));
    assert.ok(html.includes('John Racine') && html.includes('Pat Lee'));
    assert.ok(html.includes('nm-flag-new') && html.includes('nm-flag-stalled'));
    assert.ok(html.includes('source: li-dm') && html.includes('untagged'));
    assert.ok(html.includes('1 new in 24 hours') && html.includes('1 stalled'));
    assert.ok(html.includes('href="/verify/c1"'));
  });

  await t('the admin home says so when the list could not load, and when there is nobody', async () => {
    const failed = await ejs.renderFile(path.join(__dirname, '../views/internal-dashboard.ejs'), dashLocals({ newMembers: { rows: [], summary: { total: 0, new24h: 0, members: 0, stalled: 0 }, failed: true } }));
    assert.ok(failed.includes('could not load just now'));
    const none = await ejs.renderFile(path.join(__dirname, '../views/internal-dashboard.ejs'), dashLocals({}));
    assert.ok(none.includes('No new accounts in the last 30 days'));
  });

  await t('the charts load from our own site, never from an outside host, and the file is really there', async () => {
    const html = await ejs.renderFile(path.join(__dirname, '../views/internal-dashboard.ejs'), dashLocals({}));
    assert.ok(html.includes('src="/js/vendor/chart.umd.js"'));
    assert.ok(!/cdnjs|cdn\.jsdelivr|unpkg/.test(html));
    assert.ok(html.includes("typeof Chart === 'undefined'"));
    const file = path.join(__dirname, '../public/js/vendor/chart.umd.js');
    assert.ok(fs.statSync(file).size > 100000);
    assert.ok(fs.readFileSync(file, 'utf8').includes('Chart.js v4'));
  });

  await t('the staff pages show when and from where a person joined', async () => {
    const when = new Date('2026-12-11T23:02:00Z');
    const list = await ejs.renderFile(path.join(__dirname, '../views/internal-verify-list.ejs'), { candidates: [{ _id: 'c1', firstName: 'John', lastName: 'Racine', email: 'j@x.com', createdAt: when, workHistory: [], educationHistory: [], certifications: [] }], conduct: new Set() });
    assert.ok(list.includes('joined Dec 11, 6:02 PM ET'), list.match(/joined[^<]*/));
    const person = await ejs.renderFile(path.join(__dirname, '../views/internal-person.ejs'), { type: 'candidate', doc: { _id: 'c1', firstName: 'John', lastName: 'Racine', email: 'j@x.com', createdAt: when, source: 'li-dm' }, items: [], conductCount: 0, kinds: [], outcomes: [], noteMsg: null, noteSaved: false, csrfToken: 'x' });
    assert.ok(person.includes('joined Dec 11, 2026, 6:02 PM ET') && person.includes('source: li-dm'));
  });

  console.log(`\n${n} tests passed`);
})().catch((e) => { console.error(e); process.exit(1); });

function dashLocals(extra) {
  const empty = { rows: [], summary: { total: 0, new24h: 0, members: 0, stalled: 0 }, days: 30 };
  return Object.assign({
    newMembers: empty, newMembersHelpers: { fmtWhen: nm.fmtWhen, ago: nm.ago },
    integrityCount: 0, chatGapCount: 0, outsideUsCount: 0, hireReviewCount: 0, extensionReviewCount: 0, skillRequestCount: 0,
    customTestCount: 0, creditRequestCount: 0, inviteRequestCount: 0, linkedInShareCount: 0, catalogRequestCount: 0,
    verificationCount: 0, verificationOpen: 0, candidateCount: 0, flaggedCount: 0, disputeAttentionCount: 0,
    signupChart: { labels: ['2026-12-13'], recruiters: [0], candidates: [1] }, trafficChart: null,
  }, extra);
}
