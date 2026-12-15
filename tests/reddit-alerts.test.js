// Run: RESEND_API_KEY=re_test node tests/reddit-alerts.test.js
// Reddit Replies: parsing F5Bot mail, saving, triage and drafts, limits, brand mentions, the staff queue. Nothing posts anywhere.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.REDDIT_DRAFTS = 'on';
process.env.MOCK_EMAIL = 'true';
const assert = require('assert');
const ejs = require('ejs');
const path = require('path');
const RedditAlert = require('../src/models/RedditAlert');
const SubredditNote = require('../src/models/SubredditNote');
const emailService = require('../src/services/emailService');
const ra = require('../src/services/redditAlerts');

let n = 0, failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } }

// --- in-memory stand-ins ---
let store = [];
const ok = (r, f) => Object.entries(f).every(([k, v]) => {
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if ('$in' in v) return v.$in.includes(r[k]);
    if ('$ne' in v) return r[k] !== v.$ne;
    if ('$gte' in v) return r[k] && new Date(r[k]) >= v.$gte;
  }
  return r[k] === v;
});
const mk = (doc) => { const r = { drafts: [], status: 'new', relevance: '', receivedAt: new Date(), ...doc, _id: String(store.length + 1).padStart(24, '0') }; r.save = async () => {}; r.toObject = () => ({ ...r }); return r; };
RedditAlert.create = async (doc) => { if (store.some((r) => r.dedupeKey === doc.dedupeKey)) { const e = new Error('dup'); e.code = 11000; throw e; } const r = mk(doc); store.push(r); return r; };
RedditAlert.findOne = async (f) => store.find((r) => ok(r, f)) || null;
RedditAlert.findById = async (id) => store.find((r) => r._id === id) || null;
RedditAlert.countDocuments = async (f) => store.filter((r) => ok(r, f)).length;
RedditAlert.find = (f) => { const rows = store.filter((r) => ok(r, f)); const p = Promise.resolve(rows); p.sort = () => p; p.limit = () => p; return p; };
const notes = [];
SubredditNote.findOne = async ({ name }) => notes.find((x) => x.name === name) || null;
SubredditNote.find = () => { const p = Promise.resolve(notes); p.sort = () => p; return p; };
SubredditNote.findOneAndUpdate = async ({ name }, u) => { let x = notes.find((y) => y.name === name); if (!x) { x = { name }; notes.push(x); } Object.assign(x, u.$set); return x; };
const alerts = []; emailService.sendStaffAlertEmail = async (a) => { alerts.push(a); };

const fixture = `<div><h2>F5Bot found something!</h2><h3>Keyword: "ghost jobs"</h3>
<p>Reddit Comments (/r/recruitinghell/): <a href="https://www.reddit.com/r/recruitinghell/comments/abc/ive_applied/def/?context=3&amp;x=1"><b>I&#39;ve applied to around 1500 jobs in the past few months</b></a> by scizu<br><code>I'm working on ways to identify the scammers and if companies are posting <b>ghost jobs</b>. Let me know if you have any ideas.</code></p>
<p>Reddit Posts (/r/jobs/): <a href="https://www.reddit.com/r/jobs/comments/zzz/ghost/">Are ghost jobs legal?</a> by bob<br>Seen so many <b>ghost jobs</b> lately.</p>
<p>Do you have comments or suggestions about F5Bot? Please hit reply and let me know what you think!</p>
<div>Searching for reliable web hosting? KnownHost delivers top-tier services at <a href="https://www.knownhost.com">https://www.knownhost.com</a></div></div>`;
const reply = (o) => JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(o) }] });
const fakeFetch = (o, calls = []) => async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, json: async () => JSON.parse(reply(o)) }; };
const good = { relevance: 'high', target: 'post', needs_context: true, why: 'Someone asking for ideas.', drafts: ['One thing that helps is checking the company careers page for the same role.', 'Look at how long a posting has been up and whether it keeps getting reposted.'] };

(async () => {
  await t('parses the real alert layout: keyword, source, subreddit, link, title, author, snippet; ignores the ad', () => {
    const items = ra.parseAlert(fixture);
    assert.strictEqual(items.length, 2);
    const [c, p] = items;
    assert.strictEqual(c.keyword, 'ghost jobs'); assert.strictEqual(c.kind, 'comment'); assert.strictEqual(c.subreddit, 'recruitinghell');
    assert.strictEqual(c.url, 'https://www.reddit.com/r/recruitinghell/comments/abc/ive_applied/def/?context=3&x=1');
    assert.strictEqual(c.title, "I've applied to around 1500 jobs in the past few months"); assert.strictEqual(c.author, 'scizu');
    assert(/^I'm working on ways to identify the scammers/.test(c.snippet) && /ghost jobs\. Let me know/.test(c.snippet));
    assert(!/KnownHost|F5Bot/.test(c.snippet + p.snippet));
    assert.strictEqual(p.kind, 'post'); assert.strictEqual(p.subreddit, 'jobs'); assert.strictEqual(p.snippet, 'Seen so many ghost jobs lately.');
  });
  await t('several keywords in one email, and mail that is not an alert parses to nothing', () => {
    const two = fixture + fixture.replace('ghost jobs', 'fake candidates').replace(/Reddit Posts[\s\S]*?lately\.<\/p>/, '');
    assert(ra.parseAlert(two).some((i) => i.keyword === 'fake candidates'));
    assert.deepStrictEqual(ra.parseAlert('<p>Hello, please confirm forwarding</p>'), []);
  });
  await t('an alert is saved once, triaged, given drafts that are cleaned, and shows in the waiting count', async () => {
    store = []; const calls = [];
    const [c] = ra.parseAlert(fixture);
    const a = await ra.addAlert(c, { emailId: 'e1' }, { fetchImpl: fakeFetch({ ...good, drafts: ['Check the careers page — it matters. Visit https://x.com **now** for more help.', 'Second draft here that is long enough.'] }, calls) });
    assert.strictEqual(a.status, 'drafted'); assert.strictEqual(a.relevance, 'high'); assert.strictEqual(a.replyTarget, 'post'); assert.strictEqual(a.needsContext, true);
    assert(!/[—–]|https?:|\*/.test(a.drafts.join(' ')), 'dashes, links and markdown are stripped');
    assert.strictEqual(a.drafts.length, 2);
    assert.strictEqual(await ra.addAlert(c, { emailId: 'e1' }, { fetchImpl: fakeFetch(good) }), null, 'the same alert twice is ignored');
    assert.strictEqual(store.length, 1); assert.strictEqual(await ra.waitingCount(), 1);
    assert(/Subreddit notes for r\/recruitinghell/.test(calls[0].body.messages[0].content) && /NO AI SLOP/.test(calls[0].body.messages[0].content), 'the sub rules reach the writer');
    assert(/Snippet:/.test(calls[0].body.messages[0].content) && /NO links/.test(calls[0].body.messages[0].content));
  });
  await t('noise is ignored (no drafts, hidden), and the daily draft limit stops new drafts', async () => {
    store = [];
    const [c, p] = ra.parseAlert(fixture);
    const a = await ra.addAlert(c, {}, { fetchImpl: fakeFetch({ relevance: 'noise', target: 'post', needs_context: false, why: 'Nothing to answer.', drafts: ['x'.repeat(40)] }) });
    assert.strictEqual(a.status, 'ignored'); assert.strictEqual(a.drafts.length, 0); assert.strictEqual(await ra.waitingCount(), 0);
    for (let i = 0; i < ra.DAILY_DRAFTS; i++) store.push(mk({ dedupeKey: 'k' + i, kind: 'post', draftedAt: new Date(), status: 'posted' }));
    const b = await ra.addAlert(p, {}, { fetchImpl: fakeFetch(good) });
    assert.strictEqual(b.drafts.length, 0); assert.strictEqual(b.status, 'new', 'saved without drafts when the limit is hit');
  });
  await t('AI trouble never loses the alert', async () => {
    store = [];
    const [c] = ra.parseAlert(fixture);
    const a = await ra.addAlert(c, {}, { fetchImpl: async () => ({ ok: false, status: 500 }) });
    assert.strictEqual(a.status, 'new'); assert.strictEqual(store.length, 1);
    const b = await ra.addAlert(ra.parseAlert(fixture)[1], {}, { fetchImpl: async () => { throw new Error('boom'); } });
    assert.strictEqual(b.status, 'new');
  });
  await t('a PreCheckd mention is flagged, emailed right away, and stays in the queue even if marked noise', async () => {
    store = []; alerts.length = 0;
    const a = await ra.addAlert({ keyword: 'precheckd', source: 'Reddit', kind: 'comment', subreddit: 'jobs', url: 'https://reddit.com/q', title: 'Any verified job sites?', author: 'z', snippet: 'Has anyone tried precheckd.com?' }, {}, { fetchImpl: fakeFetch({ ...good, relevance: 'noise', drafts: [] }) });
    assert.strictEqual(a.isBrand, true); assert.strictEqual(a.status, 'drafted');
    assert.strictEqual(alerts.length, 1); assert(/mentioned PreCheckd/.test(alerts[0].subject));
    const c = await ra.addAlert({ keyword: 'ghost jobs', source: 'Reddit', kind: 'post', subreddit: 'jobs', url: 'https://reddit.com/r', title: 'x', author: 'z', snippet: 'precheckd is mentioned but the keyword is another' }, {}, { fetchImpl: fakeFetch(good) });
    assert.strictEqual(c.isBrand, false);
  });
  await t('only known senders are accepted; a non-alert from a known sender is kept to read; the F5Bot ad is never a reply', async () => {
    store = [];
    assert.strictEqual((await ra.handleMessage({ emailId: 'x', from: 'Spammer <evil@x.com>', html: fixture }, { fetchImpl: fakeFetch(good) })).dropped, true);
    assert.strictEqual(store.length, 0);
    const r = await ra.handleMessage({ emailId: 'e2', from: 'F5Bot Alerts <alerts@f5bot.com>', subject: 'F5Bot found something: ghost jobs', html: fixture }, { fetchImpl: fakeFetch(good) });
    assert.strictEqual(r.parsed, 2); assert.strictEqual(store.length, 2);
    await ra.handleMessage({ emailId: 'e3', from: 'Gmail Team <forwarding-noreply@google.com>', subject: 'Forwarding confirmation', text: 'Confirmation code: 123456' });
    const other = store.find((x) => x.kind === 'other');
    assert(other && other.status === 'other' && /123456/.test(other.rawText));
    assert.strictEqual(await ra.waitingCount(), 2, 'other mail is not a reply to write');
  });
  await t('the queue puts brand mentions first, then worth-a-reply, then low value; actions change status', async () => {
    store = [];
    store.push(mk({ dedupeKey: 'a', kind: 'post', relevance: 'low', status: 'drafted', title: 'low' }));
    store.push(mk({ dedupeKey: 'b', kind: 'post', relevance: 'high', status: 'drafted', title: 'high' }));
    store.push(mk({ dedupeKey: 'c', kind: 'comment', relevance: 'low', status: 'drafted', isBrand: true, title: 'brand' }));
    const q = await ra.listQueue();
    assert.deepStrictEqual(q.waiting.map((x) => x.title), ['brand', 'high', 'low']);
    await ra.setStatus(q.waiting[1]._id, 'posted');
    assert.strictEqual(await ra.waitingCount(), 2);
    assert.strictEqual((await RedditAlert.findById(q.waiting[1]._id)).status, 'posted');
  });
  await t('subreddit notes: saved rules replace the default, cleaned names, and a fallback for unknown subs', async () => {
    assert(/NO AI SLOP/.test(await ra.noteFor('recruitinghell')));
    await ra.saveNote('r/Recruiting', 'No self-promotion on weekdays.');
    assert.strictEqual(await ra.noteFor('recruiting'), 'No self-promotion on weekdays.');
    assert(/No rules saved/.test(await ra.noteFor('somethingnew')));
    assert.strictEqual(await ra.saveNote('', 'x'), null);
  });
  await t('a pasted post gets drafts and a link that is not http is dropped', async () => {
    store = [];
    const a = await ra.addPasted({ title: 'Help', subreddit: 'r/jobs', text: 'Applied to 500 jobs, nothing.', kind: 'post', url: 'javascript:alert(1)' }, { fetchImpl: fakeFetch(good) });
    assert.strictEqual(a.url, ''); assert.strictEqual(a.subreddit, 'jobs'); assert.strictEqual(a.drafts.length, 2);
    assert.strictEqual(await ra.addPasted({ title: '', text: '' }), null);
  });
  await t('the alert address is reserved so no member can claim it, and no code here posts anywhere', () => {
    const { RESERVED } = require('../src/utils/mailAlias');
    assert(RESERVED.has(ra.ALIAS));
    const src = require('fs').readFileSync(path.join(__dirname, '../src/services/redditAlerts.js'), 'utf8');
    assert(!/reddit\.com\/api|oauth|\/submit|\/comment['"`]/.test(src.replace(/\/\/.*$/gm, '')), 'no Reddit API calls');
  });
  await t('the page shows cards, drafts, the no-posting note and an Open on Reddit link only for http links', async () => {
    const html = await ejs.renderFile(path.join(__dirname, '../views/internal-reddit-replies.ejs'), { waiting: [{ _id: 'a1', isBrand: true, kind: 'comment', relevance: 'high', source: 'Reddit', subreddit: 'jobs', keyword: 'precheckd', receivedAt: new Date(), title: 'T', url: 'https://reddit.com/x', author: 'u', snippet: '<b>s</b>', why: 'w', replyTarget: 'post', needsContext: true, drafts: ['draft one text'] }, { _id: 'a2', kind: 'post', source: 'Reddit', receivedAt: new Date(), title: 'U', url: 'javascript:x', author: 'u', snippet: 's', drafts: [] }], ignored: [], other: [], recent: [], notes: [], notice: '', alias: 'redditalerts', hasKey: true, dailyLimit: 30, csrfToken: 'x' });
    assert(/MENTIONS PRECHECKD/.test(html) && /Nothing here posts anything/.test(html) && /redditalerts@in\.precheckd\.com/.test(html) && /draft one text/.test(html));
    assert(/Open on Reddit/.test(html) && (html.match(/Open on Reddit/g) || []).length === 1);
    assert(!/<b>s<\/b>/.test(html), 'snippet is escaped');
  });
  await t('with drafts switched off (the default) no AI call is made and the page just shows the post', async () => {
    const keep = process.env.REDDIT_DRAFTS;
    delete process.env.REDDIT_DRAFTS;
    let called = false;
    const out = await ra.draftFor({ save: async () => {}, title: 't', snippet: 's' }, { fetchImpl: async () => { called = true; return { ok: false }; } });
    assert.deepStrictEqual(out, { skipped: 'off' });
    assert.strictEqual(called, false);
    const card = { _id: 'a1', isBrand: false, kind: 'post', relevance: '', source: 'Reddit', subreddit: 'jobsearchhacks', keyword: 'ghost jobs', receivedAt: new Date(), title: 'Not commonly known job boards', url: 'https://www.reddit.com/r/x', author: 'u', snippet: 'the whole post text', drafts: ['an old draft'], relevance: 'high', why: 'old triage note' };
    const html = await ejs.renderFile(path.join(__dirname, '../views/internal-reddit-replies.ejs'), { waiting: [card], ignored: [], other: [], recent: [], notes: [], notice: '', alias: 'redditalerts', hasKey: true, draftsOn: false, dailyLimit: 20, csrfToken: 'x' });
    assert(/the whole post text/.test(html) && /Open on Reddit/.test(html) && /I posted it/.test(html) && /Skip/.test(html));
    assert(!/Write drafts|No drafts yet|Subreddit notes|Drafts only see|an old draft|old triage note|WORTH A REPLY/.test(html), 'no draft or AI triage parts on the page');
    process.env.REDDIT_DRAFTS = keep;
  });
  await t('alerts written by Kent himself are never added or listed', async () => {
    assert(ra.isMine('Kent_Builds') && ra.isMine('u/kent_builds') && !ra.isMine('someone_else') && !ra.isMine(''));
    const before = await RedditAlert.countDocuments({});
    const out = await ra.addAlert({ keyword: 'precheckd', source: 'Reddit', kind: 'comment', subreddit: 'x', url: 'https://r/1', title: 'My own reply', author: 'Kent_Builds', snippet: 'precheckd is mine' });
    assert.strictEqual(out, null);
    assert.strictEqual(await RedditAlert.countDocuments({}), before);
  });
  console.log(`\n${n} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
