// Run: node tests/internal-dashboard.test.js
// The staff dashboard must always link every staff page, grouped, with quiet queues collapsed.
const assert = require('assert');
const ejs = require('ejs');
const path = require('path');

const base = {
  candidateCount: 3, flaggedCount: 0, integrityCount: 0, customTestCount: 0, skillRequestCount: 0, catalogRequestCount: 0,
  chatGapCount: 0, outsideUsCount: 0, hireReviewCount: 0, verificationCount: 0, verificationOpen: 0, inviteRequestCount: 0,
  linkedInShareCount: 0, creditRequestCount: 0, disputeAttentionCount: 0,
  signupChart: { labels: [], recruiters: [], candidates: [] }, trafficChart: null,
  newMembers: { rows: [], summary: { total: 0, new24h: 0, members: 0, stalled: 0 }, days: 30 },
  newMembersHelpers: { fmtWhen: (d) => String(d), ago: () => '' },
};
const file = path.join(__dirname, '..', 'views', 'internal-dashboard.ejs');
const render = (o) => ejs.renderFile(file, { ...base, ...o });
const ALL = ['/verify', '/notes', '/fraud', '/integrity-review', '/custom-tests', '/skill-requests', '/catalog-requests', '/chat-logs', '/outside-us',
  '/hire-review', '/extension-review', '/verification-cases', '/billing-overview', '/sources', '/test-credits', '/invites', '/linkedin-shares', '/credit-requests', '/disputes'];
let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

(async () => {
  await t('every staff page is linked when nothing is waiting', async () => {
    const html = await render({});
    ALL.forEach((h) => assert.ok(html.includes(`href="${h}"`), h + ' missing'));
    assert.ok(html.includes('Nothing waiting on you right now.'));
  });
  await t('every staff page is linked when everything is waiting', async () => {
    const html = await render({ flaggedCount: 2, integrityCount: 1, customTestCount: 3, hireReviewCount: 1, verificationCount: 2, verificationOpen: 5,
      inviteRequestCount: 4, linkedInShareCount: 1, creditRequestCount: 1, disputeAttentionCount: 1, catalogRequestCount: 2, skillRequestCount: 1, extensionReviewCount: 1 });
    ALL.forEach((h) => assert.ok(html.includes(`href="${h}"`), h + ' missing'));
    assert.ok(!html.includes('Nothing waiting on you right now.'));
    assert.ok(!html.includes('class="id-quiet-row"'));
  });
  await t('only queues with work show as cards; the rest collapse to quiet rows', async () => {
    const html = await render({ inviteRequestCount: 4, verificationCount: 2, verificationOpen: 5 });
    const needs = html.slice(html.indexOf('Needs you'), html.indexOf('People and records'));
    assert.ok(needs.includes('4 waiting') && needs.includes('2 need you') && needs.includes('5 open'));
    assert.strictEqual((needs.match(/class="id-card"/g) || []).length, 2);
    assert.strictEqual((needs.match(/class="id-quiet-row"/g) || []).length, 8);
  });
  await t('sections appear in order', async () => {
    const html = await render({});
    const i = ['Needs you', 'People and records', 'Money and growth', 'What to build next'].map((s) => html.indexOf(s));
    assert.ok(i.every((x) => x > -1) && i.every((x, k) => k === 0 || x > i[k - 1]));
  });
  console.log(`\n${n} tests passed`);
})().catch((e) => { console.log('FAIL ' + e.message); process.exit(1); });
