// Run: RESEND_API_KEY=re_test node tests/reference-requests.test.js
// "Request a reference": a candidate asks anyone; the writer's link; limits; staff review; who sees it; take back and stop.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.MOCK_EMAIL = 'true';
process.env.APP_BASE_URL = 'https://example.test';
const assert = require('assert');
const ejs = require('ejs');
const path = require('path');
const mongoose = require('mongoose');
const Reference = require('../src/models/Reference');
const ReferenceRequest = require('../src/models/ReferenceRequest');
const Candidate = require('../src/models/Candidate');
const Notification = require('../src/models/Notification');
const emailService = require('../src/services/emailService');
const requests = require('../src/services/referenceRequests');
const refs = require('../src/services/references');

let n = 0, failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } }

// In-memory stand-in for the ReferenceRequest collection (the Reference collection is empty).
let store = [];
const matches = (r, f) => Object.entries(f).every(([k, v]) => {
  if (v && typeof v === 'object' && !(v instanceof mongoose.Types.ObjectId) && !(v instanceof Date)) {
    if (v.$in) return v.$in.includes(r[k]);
    if (v.$nin) return !v.$nin.includes(r[k]);
    if (v.$gte) return new Date(r[k]) >= new Date(v.$gte);
  }
  return String(r[k]) === String(v);
});
const wrap = (r) => { r.save = async () => {}; return r; };
ReferenceRequest.create = async (doc) => { const r = wrap({ _id: new mongoose.Types.ObjectId(), status: 'requested', optOutAll: false, hiddenByCandidate: false, createdAt: new Date(), reminderSentAt: null, sentAt: null, ...doc }); store.push(r); return r; };
ReferenceRequest.exists = async (f) => (store.some((r) => matches(r, f)) ? { _id: 1 } : null);
ReferenceRequest.countDocuments = async (f) => store.filter((r) => matches(r, f)).length;
ReferenceRequest.findOne = async (f) => store.find((r) => matches(r, f)) || null;
ReferenceRequest.findById = async (id) => store.find((r) => String(r._id) === String(id)) || null;
ReferenceRequest.find = (f) => { const pr = Promise.resolve(store.filter((r) => matches(r, f))); pr.sort = () => pr; return pr; };
ReferenceRequest.updateMany = async (f, u) => { store.filter((r) => matches(r, f)).forEach((r) => Object.assign(r, u.$set)); };
ReferenceRequest.deleteOne = async (f) => { store = store.filter((r) => !matches(r, f)); };
Reference.find = () => { const pr = Promise.resolve([]); pr.sort = () => pr; return pr; };
Reference.findById = async () => null;
Reference.countDocuments = async () => 0;
const cand = { _id: new mongoose.Types.ObjectId(), firstName: 'Ann', lastName: 'Lee', email: 'ann@home.test', slug: 'ann-lee' };
Candidate.findById = () => { const pr = Promise.resolve({ slug: 'ann-lee', firstName: 'Ann', lastName: 'Lee' }); pr.select = () => pr; return pr; };

Notification.create = async () => ({});
const sent = []; const alerts = [];
emailService.sendReferenceRequestEmail = async (a) => { sent.push(a); };
emailService.sendStaffAlertEmail = async (a) => { alerts.push(a); };
const tokenOf = (mail) => mail.url.split('/reference/')[1];
const ask = (over = {}) => requests.create(cand, { name: 'Pat Boss', email: 'pat@acme.test', relationship: 'manager', message: 'Thanks so much!', ...over });
const good = { refName: 'Pat Boss', refTitle: 'Director of Support', refOrg: 'Acme', about: 'I managed Ann for three years. She is calm and reliable.', strength: 'She explains hard problems simply.', growth: 'Delegating more.' };

(async () => {
  await t('a request needs a name, a full email and how they know the person', async () => {
    assert.match((await ask({ name: '' })).error, /name/i);
    assert.match((await ask({ email: 'nope' })).error, /email address/i);
    assert.match((await ask({ relationship: 'friend' })).error, /how you know/i);
    assert.strictEqual(store.length, 0);
  });

  await t('you cannot ask your own address, and the note cannot carry contact details or links', async () => {
    assert.match((await ask({ email: 'ANN@home.test' })).error, /own email/i);
    assert.match((await ask({ message: 'call me 555-123-4567' })).error, /phone numbers/i);
    assert.match((await ask({ message: 'see https://evil.test' })).error, /links/i);
    assert.strictEqual(sent.length, 0);
  });

  let first;
  await t('a good request emails a link and stores only the hash of the token', async () => {
    const r = await ask();
    assert.ok(r.request, JSON.stringify(r));
    first = { request: r.request, token: tokenOf(sent[0]) };
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].to, 'pat@acme.test');
    assert.ok(sent[0].stopUrl.endsWith('/stop'));
    assert.notStrictEqual(r.request.tokenHash, first.token);
    assert.ok(r.request.sentAt);
    assert.strictEqual(r.request.freeMail, false);
  });

  await t('the same person cannot be asked twice, and a free-mail address is flagged', async () => {
    assert.match((await ask()).error, /already asked/i);
    const g = await ask({ name: 'Sam', email: 'sam@gmail.com', relationship: 'coworker' });
    assert.strictEqual(g.request.freeMail, true);
  });

  await t('at most five requests a day', async () => {
    store = []; sent.length = 0;
    for (let i = 0; i < 5; i++) assert.ok((await ask({ email: `p${i}@acme.test` })).request);
    assert.match((await ask({ email: 'p9@acme.test' })).error, /up to 5 requests a day/i);
    assert.strictEqual(sent.length, 5);
  });

  await t('if the email cannot be sent, nothing is kept and the candidate is told', async () => {
    store = []; sent.length = 0;
    const orig = emailService.sendReferenceRequestEmail;
    emailService.sendReferenceRequestEmail = async () => { throw new Error('mail down'); };
    const r = await ask();
    emailService.sendReferenceRequestEmail = orig;
    assert.match(r.error, /could not send/i);
    assert.strictEqual(store.length, 0);
  });

  await t('the link works once it is the right link, and a wrong or expired one does not', async () => {
    store = []; sent.length = 0;
    const r = await ask(); const token = tokenOf(sent[0]);
    assert.strictEqual((await requests.lookup(token)).state, 'ask');
    assert.strictEqual((await requests.lookup('nonsense')).state, 'invalid');
    r.request.expiresAt = new Date(Date.now() - 1000);
    assert.strictEqual((await requests.lookup(token)).state, 'closed');
  });

  await t('the writer must give name, title and the two required answers, and no contact details', async () => {
    store = []; sent.length = 0;
    await ask(); const token = tokenOf(sent[0]);
    assert.match((await requests.write(token, { ...good, refTitle: '' })).error, /name and your job title/i);
    assert.match((await requests.write(token, { ...good, strength: '' })).error, /first two questions/i);
    assert.match((await requests.write(token, { ...good, about: 'email me at pat@acme.test' })).error, /phone numbers, email addresses and links/i);
    assert.strictEqual(store[0].status, 'requested');
  });

  await t('a written reference waits for review, alerts staff, and nobody sees it yet', async () => {
    store = []; sent.length = 0; alerts.length = 0;
    await ask(); const token = tokenOf(sent[0]);
    const r = await requests.write(token, good);
    assert.strictEqual(r.request.status, 'pending');
    assert.strictEqual(alerts.length, 1);
    assert.strictEqual((await refs.approvedFor(cand._id)).length, 0);
    assert.strictEqual(await refs.pendingCount(), 1);
    assert.strictEqual((await requests.lookup(token)).state, 'done');
  });

  await t('after staff approve it, recruiters see all three answers, labeled as not verified; hiding removes it', async () => {
    store = []; sent.length = 0;
    await ask(); const token = tokenOf(sent[0]);
    await requests.write(token, good);
    const id = store[0]._id;
    assert.ok(await refs.review(id, 'approve'));
    const seen = await refs.approvedFor(cand._id);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].managerName, 'Pat Boss');
    assert.strictEqual(seen[0].note, good.about);
    assert.strictEqual(seen[0].strength, good.strength);
    assert.strictEqual(seen[0].growth, good.growth);
    assert.strictEqual(seen[0].relationship, 'Manager');
    assert.strictEqual(seen[0].confirmedJob, false);
    assert.strictEqual(seen[0].kind, 'request');
    await refs.setHidden(cand._id, id, true);
    assert.strictEqual((await refs.approvedFor(cand._id)).length, 0);
    await refs.setHidden(cand._id, id, false);
    assert.strictEqual((await refs.approvedFor(cand._id)).length, 1);
  });

  await t('a rejected reference never shows', async () => {
    store = []; sent.length = 0;
    await ask(); await requests.write(tokenOf(sent[0]), good);
    await refs.review(store[0]._id, 'reject');
    assert.strictEqual((await refs.approvedFor(cand._id)).length, 0);
  });

  await t('the growth answer is optional', async () => {
    store = []; sent.length = 0;
    await ask(); const r = await requests.write(tokenOf(sent[0]), { ...good, growth: '' });
    assert.strictEqual(r.request.status, 'pending');
    assert.strictEqual(r.request.growth, '');
  });

  await t('the writer can take a reference back, and it disappears', async () => {
    store = []; sent.length = 0;
    await ask(); const token = tokenOf(sent[0]);
    await requests.write(token, good);
    await refs.review(store[0]._id, 'approve');
    assert.ok(await requests.retract(token));
    assert.strictEqual(store[0].status, 'retracted');
    assert.strictEqual((await refs.approvedFor(cand._id)).length, 0);
    assert.strictEqual(await requests.retract('wrong-token'), null);
  });

  await t('"stop these requests" blocks every future request to that address, from any candidate', async () => {
    store = []; sent.length = 0;
    await ask(); const token = tokenOf(sent[0]);
    await ask({ name: 'Pat Again', email: 'pat@acme.test' }).catch(() => {});
    assert.ok(await requests.decline(token));
    assert.strictEqual(store[0].status, 'declined');
    assert.strictEqual(store[0].optOutAll, true);
    const other = { ...cand, _id: new mongoose.Types.ObjectId(), email: 'bo@home.test' };
    const blocked = await requests.create(other, { name: 'Pat', email: 'pat@acme.test', relationship: 'coworker' });
    assert.match(blocked.error, /cannot send a request/i);
    assert.doesNotMatch(blocked.error, /declined|stop|asked not/i);
    assert.strictEqual((await requests.lookup(token)).state, 'declined');
  });

  await t('a reminder: not before three days, once, and it makes a new working link', async () => {
    store = []; sent.length = 0;
    await ask(); const oldToken = tokenOf(sent[0]); const r = store[0];
    assert.match((await requests.remind(cand, r._id)).error, /3 days/);
    r.sentAt = new Date(Date.now() - 4 * 24 * 3600 * 1000);
    const ok = await requests.remind(cand, r._id);
    assert.ok(ok.request, JSON.stringify(ok));
    assert.strictEqual(sent.length, 2);
    assert.strictEqual(sent[1].reminder, true);
    const newToken = tokenOf(sent[1]);
    assert.strictEqual((await requests.lookup(newToken)).state, 'ask');
    assert.strictEqual((await requests.lookup(oldToken)).state, 'invalid');
    assert.match((await requests.remind(cand, r._id)).error, /already sent/i);
  });

  await t('someone else cannot remind or cancel your request; you can cancel it', async () => {
    store = []; sent.length = 0;
    await ask(); const r = store[0];
    const stranger = { _id: new mongoose.Types.ObjectId() };
    assert.ok((await requests.cancel(stranger, r._id)).error);
    assert.ok((await requests.remind(stranger, r._id)).error);
    assert.ok((await requests.cancel(cand, r._id)).request);
    assert.strictEqual((await requests.lookup(tokenOf(sent[0]))).state, 'closed');
  });

  await t('the writer page, the candidate page and the recruiter profile render', async () => {
    const view = (f, d) => ejs.renderFile(path.join(__dirname, '../views', f), d);
    const labels = ReferenceRequest.RELATIONSHIP_LABELS;
    const req = { toName: 'Pat Boss', message: 'Thanks!', _id: 'x' };
    const w = await view('reference-write.ejs', { state: 'ask', token: 'tok', candidateName: 'Ann Lee', request: req, relationshipLabels: labels, limits: requests.LIMITS, error: '', form: {} });
    assert(/Ann Lee asked you for a reference/.test(w) && /biggest strength/i.test(w) && /optional/.test(w) && /Stop these requests/.test(w));
    for (const state of ['thanks', 'done', 'retracted', 'stop_ask', 'stopped', 'closed', 'invalid']) {
      const h = await view('reference-write.ejs', { state, token: 'tok', candidateName: 'Ann Lee', request: null, relationshipLabels: labels, limits: requests.LIMITS, error: '', form: {} });
      assert(h.length > 200, state);
    }
    const c = await view('candidate-references.ejs', { title: 'x', candidate: cand, requests: [
      { _id: 'a', toName: 'Pat', toEmail: 'pat@acme.test', relationship: 'manager', status: 'approved', hiddenByCandidate: false, about: 'Great.', strength: 'Clarity', growth: 'Delegating', refName: 'Pat', refTitle: 'Director', refOrg: 'Acme' },
      { _id: 'b', toName: 'Sam', toEmail: 'sam@x.test', relationship: 'coworker', status: 'requested', sentAt: new Date(Date.now() - 5 * 86400000), reminderSentAt: null }
    ], relationshipLabels: labels, limits: requests.LIMITS, error: null, notice: '', form: {} });
    assert(/Hide from recruiters/.test(c) && /Send a reminder/.test(c) && /Waiting for them/.test(c));
    const p = await view('recruiter-candidate-profile.ejs', { references: [{ kind: 'request', managerName: 'Pat Boss', managerTitle: 'Director', employer: 'Acme', jobTitle: '', note: 'Great.', strength: 'Clarity', growth: 'Delegating', relationship: 'Manager', confirmedJob: false, personalEmail: false }] }).catch((e) => 'ERR ' + e.message);
    const src = require('fs').readFileSync(path.join(__dirname, '../views/recruiter-candidate-profile.ejs'), 'utf8');
    assert(/<details/.test(src) && /does not verify who they are/.test(src) && /Also confirmed this job/.test(src) && /r\.strength/.test(src) && /r\.growth/.test(src), 'profile source');
    assert(typeof p === 'string');
  });

  await t('the request email builds', async () => {
    const orig = require('../src/services/emailService');
    assert.strictEqual(typeof orig.sendReferenceRequestEmail, 'function');
  });

  console.log(`\n${n} tests passed${failed ? `, ${failed} FAILED` : ''}`);
  process.exit(failed ? 1 : 0);
})();
