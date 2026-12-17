// Run: RESEND_API_KEY=re_test node tests/verify-invite.test.js
// "Ask them to get verified": a member presses a button on an email from an unverified sender and that sender gets ONE
// short invitation. Never automatic, never to forged/no-reply/own/reported senders, the do-not-contact list is honored,
// there are caps, the email never names the member, and the recipient's opt-out link works (GET changes nothing).
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.APP_BASE_URL = 'https://precheckd.test';
process.env.SESSION_SECRET = 'x';
process.env.MOCK_EMAIL = 'false';
process.env.OUTREACH_POSTAL_ADDRESS = '1 Test Way, Testville NY 11111';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

// A fake mail provider, installed before the service loads (it destructures Resend on require).
const sent = [];
let sendResult = { data: { id: 'em_1' }, error: null };
require('resend').Resend = class { constructor() { this.emails = { send: async (o) => { sent.push(o); return sendResult; } }; } };

const MailMessage = require('../src/models/MailMessage');
const VerifyInvite = require('../src/models/VerifyInvite');
const Suppression = require('../src/models/Suppression');
const claimed = new Set();
const released = [];
MailMessage.findOneAndUpdate = async (q) => { if (claimed.has(String(q._id))) return null; claimed.add(String(q._id)); return { _id: q._id }; };
MailMessage.updateOne = async (q, u) => { released.push(String(q._id)); claimed.delete(String(q._id)); return {}; };
let sentBefore = null, domainCount = 0, memberCount = 0, siteCount = 0, suppressed = null;
const created = [];
VerifyInvite.findOne = async () => sentBefore;
VerifyInvite.countDocuments = async (q) => (q.toDomain ? domainCount : q.candidateId ? memberCount : siteCount);
VerifyInvite.create = async (d) => { const doc = Object.assign({ _id: '64b000000000000000000001' }, d, { save: async function () { return this; } }); created.push(doc); return doc; };
Suppression.findOne = async () => suppressed;
const supUpserts = [];
Suppression.updateOne = async (q, u) => { supUpserts.push({ q, u }); return {}; };

const vi = require('../src/services/verifyInvite');

const cand = { _id: '64a000000000000000000001', email: 'sam@example.com', firstName: 'Sam', lastName: 'Secret', emailVerifiedAt: new Date() };
let seq = 0;
const msg = (o = {}) => Object.assign({
  _id: '64c00000000000000000000' + (++seq), direction: 'in', senderCheck: 'unverified', authenticated: true,
  senderReported: false, flagged: false, fromAddress: 'Pat.Jones@acme-staffing.com', subject: 'PRIVATE SUBJECT LINE', verifyInviteSentAt: null
}, o);
const reset = () => { sent.length = 0; created.length = 0; released.length = 0; claimed.clear(); sentBefore = null; domainCount = 0; memberCount = 0; siteCount = 0; suppressed = null; sendResult = { data: { id: 'em_1' }, error: null }; };

(async () => {
  await t('only authenticated, unverified, unreported, real-person senders on other domains can be invited', () => {
    assert.strictEqual(vi.ineligible(msg(), cand), null);
    assert.ok(vi.ineligible(msg({ senderCheck: 'verified_recruiter' }), cand));
    assert.ok(vi.ineligible(msg({ authenticated: false }), cand), 'a forged From is never emailed');
    assert.ok(vi.ineligible(msg({ senderReported: true }), cand));
    assert.ok(vi.ineligible(msg({ flagged: true }), cand));
    assert.ok(vi.ineligible(msg({ direction: 'out' }), cand));
    assert.ok(vi.ineligible(msg({ fromAddress: 'noreply@acme.com' }), cand), 'no-reply addresses are skipped');
    assert.ok(vi.ineligible(msg({ fromAddress: 'x@in.precheckd.com' }), cand));
    assert.ok(vi.ineligible(msg({ fromAddress: 'sam@example.com' }), cand), 'not the member\'s own address');
    assert.ok(vi.ineligible(msg({ fromAddress: 'not an email' }), cand));
  });

  await t('the button needs a postal address (or the mock mode)', () => {
    assert.strictEqual(vi.available(), true);
    const keep = process.env.OUTREACH_POSTAL_ADDRESS; delete process.env.OUTREACH_POSTAL_ADDRESS;
    assert.strictEqual(vi.available(), false);
    process.env.MOCK_EMAIL = 'true'; assert.strictEqual(vi.available(), true); process.env.MOCK_EMAIL = 'false';
    process.env.OUTREACH_POSTAL_ADDRESS = keep;
  });

  await t('happy path: one neutral email, join link tagged for /sources, opt-out link, postal address, no name, no quoted mail', async () => {
    reset();
    const m = msg();
    const r = await vi.sendInvite({ message: m, candidate: cand });
    assert.deepStrictEqual(r, { ok: true });
    assert.strictEqual(sent.length, 1);
    const e = sent[0];
    assert.strictEqual(e.to, 'pat.jones@acme-staffing.com');
    assert.ok(e.text.includes('https://precheckd.test/founding-recruiter?src=verify-invite'));
    assert.ok(/https:\/\/precheckd\.test\/outreach\/v\/[a-f0-9]{24}\.[a-f0-9]{32}/.test(e.text));
    assert.ok(e.text.includes('PreCheckd, 1 Test Way, Testville NY 11111') && e.html.includes('1 Test Way'));
    assert.ok(e.headers['List-Unsubscribe'] && e.headers['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click');
    for (const secret of ['Sam', 'Secret', 'PRIVATE SUBJECT LINE']) assert.ok(!e.text.includes(secret) && !e.html.includes(secret), secret + ' is not in the email');
    assert.ok(!/\bAI\b/.test(e.text));
    assert.strictEqual(created[0].status, 'sent'); assert.ok(created[0].sentAt);
  });

  await t('a second press on the same message (double click) sends nothing more', async () => {
    reset();
    const m = msg();
    assert.deepStrictEqual(await vi.sendInvite({ message: m, candidate: cand }), { ok: true });
    assert.deepStrictEqual(await vi.sendInvite({ message: m, candidate: cand }), { error: 'duplicate' });
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(await vi.sendInvite({ message: msg({ verifyInviteSentAt: new Date() }), candidate: cand }), { error: 'duplicate' });
  });

  await t('the same address is invited once per 30 days, even from another member\'s message', async () => {
    reset(); sentBefore = { _id: 'x' };
    assert.deepStrictEqual(await vi.sendInvite({ message: msg(), candidate: cand }), { error: 'duplicate' });
    assert.strictEqual(sent.length, 0);
  });

  await t('the do-not-contact list (address or domain) blocks it', async () => {
    reset(); suppressed = { value: 'acme-staffing.com' };
    assert.deepStrictEqual(await vi.sendInvite({ message: msg(), candidate: cand }), { error: 'blocked' });
    assert.strictEqual(sent.length, 0);
  });

  await t('caps: 3 per company domain, 5 per member per day, 50 per site per day', async () => {
    reset(); domainCount = 3;
    assert.deepStrictEqual(await vi.sendInvite({ message: msg(), candidate: cand }), { error: 'domain_cap' });
    reset(); memberCount = 5;
    assert.deepStrictEqual(await vi.sendInvite({ message: msg(), candidate: cand }), { error: 'member_cap' });
    reset(); siteCount = 50;
    assert.deepStrictEqual(await vi.sendInvite({ message: msg(), candidate: cand }), { error: 'site_cap' });
    assert.strictEqual(sent.length, 0);
  });

  await t('a member who has not confirmed their email cannot use it; unavailable and ineligible are refused', async () => {
    reset();
    assert.deepStrictEqual(await vi.sendInvite({ message: msg(), candidate: Object.assign({}, cand, { emailVerifiedAt: null }) }), { error: 'not_verified' });
    assert.deepStrictEqual(await vi.sendInvite({ message: msg({ authenticated: false }), candidate: cand }), { error: 'not_eligible' });
    const keep = process.env.OUTREACH_POSTAL_ADDRESS; delete process.env.OUTREACH_POSTAL_ADDRESS;
    assert.deepStrictEqual(await vi.sendInvite({ message: msg(), candidate: cand }), { error: 'unavailable' });
    process.env.OUTREACH_POSTAL_ADDRESS = keep;
    assert.strictEqual(sent.length, 0);
  });

  await t('if the mail provider fails, the message is released so the member can try again, and nothing counts as sent', async () => {
    reset(); sendResult = { data: null, error: { message: 'boom' } };
    const m = msg();
    assert.deepStrictEqual(await vi.sendInvite({ message: m, candidate: cand }), { error: 'send_failed' });
    assert.strictEqual(released.length, 1);
    assert.strictEqual(created[0].status, 'failed');
    sendResult = { data: { id: 'em_2' }, error: null };
    assert.deepStrictEqual(await vi.sendInvite({ message: m, candidate: cand }), { ok: true });
  });

  await t('the opt-out page: GET changes nothing, POST puts the address on the do-not-contact list, bad tokens are refused', async () => {
    reset();
    const { verifyChoiceUrl } = require('../src/utils/outreachToken');
    VerifyInvite.findById = async (id) => (String(id) === '64b000000000000000000001' ? { _id: id, toEmail: 'pat.jones@acme-staffing.com', stoppedAt: null, save: async function () { return this; } } : null);
    const app = express();
    app.use(express.urlencoded({ extended: true }));
    app.set('view engine', 'ejs'); app.set('views', path.join(__dirname, '../views'));
    app.use('/outreach', require('../src/routes/outreach'));
    const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    const port = server.address().port;
    const call = (method, p) => new Promise((resolve, reject) => {
      const req = http.request({ port, path: p, method, headers: { 'content-type': 'application/x-www-form-urlencoded' } }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
      req.on('error', reject); req.end();
    });
    try {
      const url = new URL(verifyChoiceUrl('64b000000000000000000001'));
      let r = await call('GET', url.pathname);
      assert.strictEqual(r.status, 200); assert.ok(r.body.includes('Stop emails like this'));
      assert.strictEqual(supUpserts.length, 0, 'opening the link does not opt anyone out');
      r = await call('POST', url.pathname);
      assert.strictEqual(r.status, 200); assert.ok(r.body.includes('will not send this address any more emails'));
      assert.strictEqual(supUpserts.length, 1);
      assert.strictEqual(supUpserts[0].q.value, 'pat.jones@acme-staffing.com');
      assert.strictEqual(supUpserts[0].u.$setOnInsert.reason, 'opt_out');
      r = await call('POST', '/outreach/v/64b000000000000000000001.' + 'f'.repeat(32));
      assert.strictEqual(r.status, 400);
      r = await call('GET', '/outreach/v/nonsense');
      assert.strictEqual(r.status, 400);
      assert.strictEqual(supUpserts.length, 1);
    } finally { server.close(); }
  });

  await t('the message page shows the button only on unverified mail, and the route is candidate-only', () => {
    const view = fs.readFileSync(path.join(__dirname, '../views/mail-detail.ejs'), 'utf8');
    assert.ok(view.includes('Ask them to get verified') && view.includes("/ask-verify"));
    assert.ok(view.includes("Your name isn't shared"));
    const route = fs.readFileSync(path.join(__dirname, '../src/routes/mail.js'), 'utf8');
    assert.ok(/router\.post\('\/:id\/ask-verify'[\s\S]*?req\.ns !== 'candidate'/.test(route));
    assert.ok(fs.readFileSync(path.join(__dirname, '../src/services/inboundEmail.js'), 'utf8').includes('authenticated: Boolean(authenticated)'), 'authentication result is stored');
  });

  console.log('\n' + n + ' passed'); process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
