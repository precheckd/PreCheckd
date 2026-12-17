// Run: node tests/signup-alert.test.js
// The instant staff email for a real new signup: it goes for candidates, recruiters and viewer invites, never for staff
// test accounts or the stubs a fraud report creates, and it can never break a signup.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const sa = require('../src/services/signupAlert');

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }
const NOW = new Date('2026-12-17T16:00:00Z');
const IGN = ['@precheckd.com'];
const rec = (o = {}) => Object.assign({ _id: 'r1', firstName: 'Pat', lastName: 'Lee', email: 'pat@acme.io', company: 'Acme', createdAt: NOW, source: 'li-dm', billing: {} }, o);
const cand = (o = {}) => Object.assign({ _id: 'c1', firstName: 'Ann', lastName: 'Bell', email: 'ann@mail.com', createdAt: NOW, billing: {} }, o);

(async () => {
  await t('real candidates and recruiters get an alert; viewer invites too', async () => {
    assert.strictEqual(sa.shouldAlert('candidate', cand(), IGN), true);
    assert.strictEqual(sa.shouldAlert('recruiter', rec(), IGN), true);
    assert.strictEqual(sa.shouldAlert('recruiter', rec({ accountTier: 'viewer' }), IGN), true);
  });

  await t('staff test accounts never alert', async () => {
    assert.strictEqual(sa.shouldAlert('recruiter', rec({ email: 'kent@precheckd.com' }), IGN), false);
    assert.strictEqual(sa.shouldAlert('candidate', cand({ email: 'Hr@PreCheckd.com' }), IGN), false);
  });

  await t('fraud-report stubs never alert', async () => {
    assert.strictEqual(sa.shouldAlert('recruiter', rec({ accountTier: 'unverified_claim' }), IGN), false);
    const fraudRoute = fs.readFileSync(path.join(__dirname, '../src/routes/fraud.js'), 'utf8');
    assert.ok(!fraudRoute.includes('signupAlert'), 'the stub-creating route does not call the alert');
  });

  await t('the email names the person, source and progress, and links to their record', async () => {
    const a = sa.buildAlert('recruiter', rec(), NOW, 'https://admin.example');
    assert.strictEqual(a.subject, 'New recruiter signup: Pat Lee (Acme)');
    assert.ok(a.paragraphs.join(' ').includes('pat@acme.io') && a.paragraphs.join(' ').includes('source: li-dm'));
    assert.ok(a.paragraphs.join(' ').includes('○ Email'));
    assert.strictEqual(a.buttonUrl, 'https://admin.example/people/recruiter/r1');
    const c = sa.buildAlert('candidate', cand(), NOW, 'https://admin.example');
    assert.strictEqual(c.subject, 'New candidate signup: Ann Bell');
    assert.ok(c.paragraphs.join(' ').includes('untagged'));
    assert.strictEqual(c.buttonUrl, 'https://admin.example/verify/c1');
    assert.ok(sa.buildAlert('recruiter', rec({ accountTier: 'viewer' }), NOW).subject.includes('viewer invite'));
  });

  await t('it sends once for a real signup, nothing for a test, and never throws', async () => {
    const sent = [];
    const send = async (m) => { sent.push(m); };
    assert.deepStrictEqual(await sa.notifyNewSignup('candidate', cand(), { send, ignore: IGN, now: NOW }), { sent: true });
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(await sa.notifyNewSignup('candidate', cand({ email: 'a@precheckd.com' }), { send, ignore: IGN, now: NOW }), { sent: false });
    assert.strictEqual(sent.length, 1);
    const boom = async () => { throw new Error('mail down'); };
    const origErr = console.error; console.error = () => {};
    const r = await sa.notifyNewSignup('recruiter', rec(), { send: boom, ignore: IGN, now: NOW });
    console.error = origErr;
    assert.deepStrictEqual(r, { sent: false, error: true });
  });

  await t('the three real signup routes call it, right after the account is saved', async () => {
    for (const f of ['founding-recruiter.js', 'candidate.js', 'viewer.js']) {
      const src = fs.readFileSync(path.join(__dirname, '../src/routes', f), 'utf8');
      assert.ok(src.includes("signupAlert').notifyNewSignup("), f + ' calls the alert');
    }
  });

  console.log(`\n${n} passed`);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
