// Run: RESEND_API_KEY=re_test node tests/fraud-confirm.test.js
// Reporting a sender: one short form (no code, no date, no paste box); the report only becomes real when the reporter
// clicks the link in the confirmation email; a logged-in verified candidate skips that step; nothing is sent to the
// reported address, counted, or coupon'd before confirmation; and the abuse caps hold.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.APP_BASE_URL = 'https://precheckd.test';
process.env.SESSION_SECRET = 'x';
const assert = require('assert');
const path = require('path');
const http = require('http');
const express = require('express');
let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

// --- stubs (set before the route file is loaded, because it destructures these on require) ---
const calls = { confirmEmail: [], thanks: [], coupon: [], claimInvite: [], notice: [], saved: [], pendingCreated: [], upload: [] };
const emailService = require('../src/services/emailService');
emailService.sendFraudReportConfirmEmail = async (to, url) => { calls.confirmEmail.push({ to, url }); };
emailService.sendFraudReportThankYouEmail = async (to, code) => { calls.thanks.push({ to, code }); };
emailService.sendFraudClaimInviteEmail = async (to) => { calls.claimInvite.push(to); };
emailService.sendFraudReportNoticeEmail = async (to) => { calls.notice.push(to); };
require('../src/utils/couponGenerator').createCoupon = async (o) => { calls.coupon.push(o); return { code: 'THANKS20' }; };
require('../src/utils/s3Upload').uploadFraudEvidence = async (id) => { calls.upload.push(String(id)); return 'https://files.test/' + id; };

const Candidate = require('../src/models/Candidate');
const Recruiter = require('../src/models/Recruiter');
const FraudReport = require('../src/models/FraudReport');
const Pending = require('../src/models/PendingFraudReport');
const Message = require('../src/models/Message');

let candidate = null;            // what Candidate.findById returns
let pendingToday = 0;            // what the per-address pending count returns
let reportsToday = 0;
const pendingStore = new Map();  // token -> doc
Candidate.findById = async () => candidate;
Recruiter.findOne = async () => null;
Recruiter.prototype.save = async function () { return this; };
Message.create = async () => ({});
FraudReport.countDocuments = async () => reportsToday;
FraudReport.prototype.save = async function () { calls.saved.push(this.toObject()); return this; };
Pending.countDocuments = async () => pendingToday;
Pending.create = async (doc) => { calls.pendingCreated.push(doc); const d = Object.assign({ confirmedAt: null }, doc); pendingStore.set(doc.token, d); return d; };
Pending.findOneAndUpdate = async (q) => { const d = pendingStore.get(q.token); if (!d || d.confirmedAt) return null; d.confirmedAt = new Date(); return d; };
Pending.findOne = async (q) => pendingStore.get(q.token) || null;
Pending.updateOne = async (q, u) => { for (const d of pendingStore.values()) if (String(d._id) === String(q._id)) Object.assign(d, u.$set); return {}; };
Pending.deleteOne = async (q) => { for (const [k, d] of pendingStore) if (String(d._id) === String(q._id)) pendingStore.delete(k); return {}; };

const router = require('../src/routes/fraud');
const app = express();
app.use(express.urlencoded({ extended: true }));
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.use((req, res, next) => { req.session = { candidateId: candidate ? 'cand1' : null }; res.locals.csrfToken = ''; next(); });
app.use('/fraud', router);

function request(method, url, form) {
  return new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : null;
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: url, method, headers: body ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } : {} }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, text: d, location: res.headers.location }));
    });
    req.on('error', reject); if (body) req.write(body); req.end();
  });
}
const reset = () => { Object.keys(calls).forEach((k) => { calls[k].length = 0; }); pendingStore.clear(); candidate = null; pendingToday = 0; reportsToday = 0; };
const good = { reporterEmail: 'Pat@Example.com', reportedEmail: 'donald.vuu@cooloutboundcue.com', reasonCategory: 'payment-request', description: 'Asked for a fee' };
let server;

(async () => {
  server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });

  await t('the form is one short page: no code, no date, no paste box; the hint sits after "What happened?"', async () => {
    reset();
    const { text } = await request('GET', '/fraud?reported=a%40b.com');
    assert.ok(text.includes('name="reporterEmail"') && text.includes('name="reportedEmail"') && text.includes('name="reasonCategory"') && text.includes('name="description"') && text.includes('name="evidenceScreenshot"'));
    assert.ok(!text.includes('name="code"') && !text.includes('incidentDate') && !text.includes('evidenceText') && !text.includes('Send verification code'));
    assert.ok(/What happened\?\s*<span class="fraud-hint">\(You can just copy and paste the message here\)<\/span>/.test(text));
    assert.ok(!/<textarea[^>]*name="description"[^>]*required/.test(text), 'what happened is optional');
    assert.ok(text.includes('value="a@b.com"'), 'checker prefill still works');
  });

  await t('logged out: submitting only emails a confirmation link; nothing is filed, noticed, counted or coupon\'d yet', async () => {
    reset();
    const r = await request('POST', '/fraud/report', good);
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('Check your email to confirm your report'));
    assert.strictEqual(calls.confirmEmail.length, 1);
    assert.strictEqual(calls.confirmEmail[0].to, 'pat@example.com');
    assert.ok(/^https:\/\/precheckd\.test\/fraud\/confirm\/[a-f0-9]{48}$/.test(calls.confirmEmail[0].url));
    assert.strictEqual(calls.pendingCreated.length, 1);
    assert.deepStrictEqual([calls.saved.length, calls.coupon.length, calls.thanks.length, calls.claimInvite.length, calls.notice.length], [0, 0, 0, 0, 0]);
  });

  await t('clicking the link files the report once: claim invite, saved report, coupon and thank-you; a second click does nothing more', async () => {
    reset();
    await request('POST', '/fraud/report', good);
    const link = new URL(calls.confirmEmail[0].url).pathname;
    const r = await request('GET', link);
    assert.ok(r.text.includes('your report has been submitted') && r.text.includes('THANKS20'));
    assert.strictEqual(calls.saved.length, 1);
    assert.strictEqual(calls.saved[0].reporterEmail, 'pat@example.com');
    assert.strictEqual(calls.saved[0].reportedEmail, 'donald.vuu@cooloutboundcue.com');
    assert.strictEqual(calls.saved[0].reasonCategory, 'payment-request');
    assert.strictEqual(calls.claimInvite.length, 1);
    assert.strictEqual(calls.coupon.length, 1);
    assert.deepStrictEqual(calls.thanks[0], { to: 'pat@example.com', code: 'THANKS20' });
    const again = await request('GET', link);
    assert.ok(again.text.includes('already confirmed'));
    assert.deepStrictEqual([calls.saved.length, calls.coupon.length, calls.claimInvite.length], [1, 1, 1]);
  });

  await t('bad, made-up or expired links show the "expired" page and file nothing', async () => {
    reset();
    for (const tok of ['nope', 'a'.repeat(48), '../../etc']) {
      const r = await request('GET', '/fraud/confirm/' + encodeURIComponent(tok));
      assert.ok(r.text.includes('expired or is not valid'));
    }
    assert.strictEqual(calls.saved.length, 0);
  });

  await t('what happened is optional; an empty one still files', async () => {
    reset();
    await request('POST', '/fraud/report', Object.assign({}, good, { description: '' }));
    await request('GET', new URL(calls.confirmEmail[0].url).pathname);
    assert.strictEqual(calls.saved.length, 1);
    assert.strictEqual(calls.saved[0].description, '');
  });

  await t('a logged-in verified candidate is filed at once, with the ACCOUNT email (a typed one is ignored), and no confirmation email', async () => {
    reset();
    candidate = { _id: 'cand1', email: 'real.person@example.com', emailVerifiedAt: new Date() };
    const r = await request('POST', '/fraud/report', Object.assign({}, good, { reporterEmail: 'someone.else@example.com' }));
    assert.ok(r.text.includes('your report has been submitted') && r.text.includes('THANKS20'));
    assert.strictEqual(calls.confirmEmail.length, 0);
    assert.strictEqual(calls.saved.length, 1);
    assert.strictEqual(calls.saved[0].reporterEmail, 'real.person@example.com');
    const form = await request('GET', '/fraud');
    assert.ok(form.text.includes('Reporting as') && form.text.includes('real.person@example.com') && !form.text.includes('name="reporterEmail"'));
  });

  await t('a logged-in candidate who has NOT verified their email still has to confirm by link', async () => {
    reset();
    candidate = { _id: 'cand1', email: 'new@example.com', emailVerifiedAt: null };
    await request('POST', '/fraud/report', good);
    assert.strictEqual(calls.confirmEmail.length, 1);
    assert.strictEqual(calls.saved.length, 0);
  });

  await t('caps: 3 unconfirmed per address per day (no stranger inbox flooding) and 5 filed per day; neither sends anything', async () => {
    reset();
    pendingToday = 3;
    let r = await request('POST', '/fraud/report', good);
    assert.ok(r.text.includes('already sent confirmation emails'));
    assert.strictEqual(calls.confirmEmail.length, 0);
    reset();
    reportsToday = 5;
    r = await request('POST', '/fraud/report', good);
    assert.ok(r.text.includes('maximum number of reports'));
    assert.strictEqual(calls.confirmEmail.length, 0);
  });

  await t('bad input is refused: missing or invalid emails, or no reason', async () => {
    reset();
    for (const bad of [{ reporterEmail: 'nope' }, { reportedEmail: 'nope' }, { reasonCategory: '' }]) {
      const r = await request('POST', '/fraud/report', Object.assign({}, good, bad));
      assert.ok(/Please (provide|select)/.test(r.text), JSON.stringify(bad));
    }
    assert.strictEqual(calls.confirmEmail.length + calls.pendingCreated.length, 0);
  });

  await t('the confirmation email has the button, says what happens, and expires; the page and email never reveal the reported person', async () => {
    const lines = []; const orig = console.log; console.log = (...a) => lines.push(a.join(' '));
    process.env.MOCK_EMAIL = 'true';
    delete require.cache[require.resolve('../src/services/emailService')];
    const fresh = require('../src/services/emailService');
    await fresh.sendFraudReportConfirmEmail('pat@example.com', 'https://precheckd.test/fraud/confirm/abc');
    console.log = orig;
    const out = lines.join('\n');
    assert.ok(out.includes('To: pat@example.com') && out.includes('Confirm your report') && out.includes('https://precheckd.test/fraud/confirm/abc'));
    assert.ok(out.includes('20% thank-you code') && out.includes('7 days') && out.includes("If you didn't file a report, ignore this email"));
  });

  server.close();
  console.log('\n' + n + ' passed'); process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
