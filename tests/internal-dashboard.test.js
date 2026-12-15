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
const ALL = ['/verify', '/notes', '/fraud', '/integrity-review', '/custom-tests', '/reference-reviews', '/reddit-replies', '/skill-requests', '/catalog-requests', '/chat-logs', '/outside-us',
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
    const html = await render({ flaggedCount: 2, integrityCount: 1, customTestCount: 3, referenceCount: 1, redditCount: 1, hireReviewCount: 1, verificationCount: 2, verificationOpen: 5,
      inviteRequestCount: 4, linkedInShareCount: 1, creditRequestCount: 1, disputeAttentionCount: 1, catalogRequestCount: 2, skillRequestCount: 1, extensionReviewCount: 1,
      newMembers: { rows: [], summary: { total: 1, new24h: 0, members: 0, stalled: 1 }, days: 30 } });
    ALL.forEach((h) => assert.ok(html.includes(`href="${h}"`), h + ' missing'));
    assert.ok(!html.includes('Nothing waiting on you right now.'));
    assert.ok(!html.includes('class="td-quiet-row"'));
  });
  await t('only queues with work show as To do rows; the rest collapse into one "Nothing waiting" list', async () => {
    const html = await render({ inviteRequestCount: 4, verificationCount: 2, verificationOpen: 5, verificationCalls: 1, verificationReplies: 1 });
    const todo = html.slice(html.indexOf('class="ad-side"'), html.indexOf('class="ad-main"'));
    assert.ok(todo.includes('4 waiting') && todo.includes('2 need you') && todo.includes('5 open'));
    assert.ok(todo.includes('1 call') && todo.includes('1 reply'));
    assert.strictEqual((todo.match(/class="td-row"/g) || []).length, 2);
    assert.ok(todo.includes('Nothing waiting (11)'));
    assert.strictEqual((todo.match(/class="td-quiet-row"/g) || []).length, 11);
  });
  await t('stalled signups show as a To do row that jumps to the New members list', async () => {
    const html = await render({ newMembers: { rows: [], summary: { total: 2, new24h: 0, members: 0, stalled: 2 }, days: 30 } });
    assert.ok(html.includes('href="#new-members"') && html.includes('2 stalled'));
    assert.ok(html.includes('id="new-members"'));
  });
  await t('the To do list sits in the right-hand column and the page is two columns wide', async () => {
    const html = await render({});
    assert.ok(html.indexOf('class="ad-side"') > -1 && html.indexOf('class="ad-main"') > -1);
    assert.ok(/\.ad-layout \{[^}]*grid-template-columns: minmax\(0, 1fr\) 380px/.test(html));
    assert.ok(/\.ad-side \{[^}]*grid-column: 2/.test(html));
    assert.ok(/max-width: 1680px/.test(html));
  });
  await t('sections appear in order', async () => {
    const html = await render({});
    const i = ['To do', 'New members', 'People and records', 'Money and growth', 'What to build next'].map((s) => html.indexOf(s));
    assert.ok(i.every((x) => x > -1));
    assert.ok(i[1] < i[2] && i[2] < i[3] && i[3] < i[4]);
  });
  console.log(`\n${n} tests passed`);
})().catch((e) => { console.log('FAIL ' + e.message); process.exit(1); });
