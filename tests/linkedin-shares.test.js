// Run: RESEND_API_KEY=re_test node tests/linkedin-shares.test.js
// The LinkedIn share queue: only open, opted-in, not-yet-shared jobs wait; marking shared stamps it once and emails the recruiter.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.MOCK_EMAIL = 'true';
process.env.PUBLIC_BASE_URL = 'https://precheckd.com';
const assert = require('assert');
const JobPosting = require('../src/models/JobPosting');
const Recruiter = require('../src/models/Recruiter');
const shares = require('../src/services/linkedInShares');

let n = 0; let failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } }
const DAY = 86400000;
const now = new Date('2026-12-10T15:00:00Z').getTime();

const mk = (id, over = {}) => ({
  _id: id, recruiterId: 'r1', status: 'open', title: 'Cloud Engineer', hiringCompany: 'Acme', arrangement: 'remote', basePayType: 'salary', baseMin: 100000, baseMax: 120000,
  closeDate: new Date(now + 5 * DAY), shareConsentAt: new Date(now - DAY), linkedInSharedAt: null, skills: [], certGroups: [], async save() { this.saved = (this.saved || 0) + 1; }, ...over,
});
let docs = [];
const matches = (d, q) => Object.entries(q).every(([k, v]) => {
  if (v && typeof v === 'object' && '$ne' in v) return d[k] !== v.$ne && !(v.$ne === null && d[k] == null);
  return d[k] === v;
});
const chain = (rows) => ({ sort() { return this; }, limit() { return Promise.resolve(rows); }, then(res, rej) { return Promise.resolve(rows).then(res, rej); } });
JobPosting.find = (q) => chain(docs.filter((d) => matches(d, q)));
JobPosting.findById = async (id) => docs.find((d) => d._id === id) || null;
Recruiter.find = async () => [{ _id: 'r1', firstName: 'Dana', lastName: 'Lee', email: 'dana@acme.test' }];
Recruiter.findById = async () => ({ _id: 'r1', firstName: 'Dana', lastName: 'Lee', email: 'dana@acme.test' });

(async () => {
  await t('only open, opted-in, not-yet-shared jobs wait', async () => {
    docs = [mk('a'), mk('b', { shareConsentAt: null }), mk('c', { linkedInSharedAt: new Date(now - DAY) }), mk('d', { status: 'closed' }), mk('e', { closeDate: new Date(now - DAY) })];
    const q = await shares.queue(now);
    assert.deepStrictEqual(q.waiting.map((r) => r.id), ['a']);
    assert.deepStrictEqual(q.done.map((r) => r.id), ['c']);
    assert.strictEqual(await shares.waitingCount(now), 1);
  });

  await t('each row has the public link, a LinkedIn share link and a starter post with no private details', async () => {
    docs = [mk('a', { address: '1 Main St', areaRule: { point: [-71, 42] } })];
    const [r] = (await shares.queue(now)).waiting;
    assert.ok(r.url.startsWith('https://precheckd.com/jobs/a/'));
    assert.strictEqual(r.shareUrl, 'https://www.linkedin.com/sharing/share-offsite/?url=' + encodeURIComponent(r.url));
    assert.ok(r.text.includes('Cloud Engineer at Acme') && r.text.includes('$100,000 to $120,000 a year'));
    assert.ok(!r.text.includes('Main St') && r.recruiter === 'Dana Lee');
  });

  await t('marking shared stamps the job once and emails the recruiter', async () => {
    docs = [mk('a')];
    const sent = [];
    const mailer = { sendJobSharedEmail: async (rec, p, o) => { sent.push([rec.email, p.title, o.publicUrl]); } };
    const r1 = await shares.markShared('a', mailer, now);
    assert.deepStrictEqual([r1.ok, r1.emailed], [true, true]);
    assert.ok(docs[0].linkedInSharedAt instanceof Date && docs[0].saved === 1);
    assert.deepStrictEqual(sent[0].slice(0, 2), ['dana@acme.test', 'Cloud Engineer']);
    assert.strictEqual((await shares.markShared('a', mailer, now)).ok, false);
    assert.strictEqual(sent.length, 1);
  });

  await t('a closed, not-opted-in or missing job cannot be marked', async () => {
    docs = [mk('a', { status: 'closed' }), mk('b', { shareConsentAt: null }), mk('c', { closeDate: new Date(now - DAY) })];
    for (const id of ['a', 'b', 'c', 'nope']) assert.strictEqual((await shares.markShared(id, null, now)).ok, false, id);
  });

  await t('a failed email still marks it shared and says so', async () => {
    docs = [mk('a')];
    const r = await shares.markShared('a', { sendJobSharedEmail: async () => { throw new Error('down'); } }, now);
    assert.deepStrictEqual([r.ok, r.emailed], [true, false]);
    assert.ok(docs[0].linkedInSharedAt);
  });

  console.log(`\n${n} tests passed`);
  if (failed) { console.log(failed + ' FAILED'); process.exit(1); }
})();
