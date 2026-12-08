// Run: RESEND_API_KEY=re_test node tests/sender-reports.test.js
// "Reported by others": distinct people, thresholds, dismissed ignored, free-mail domains never judged,
// shown in the public checker, and a lookup failure never breaks anything.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const http = require('http');
const express = require('express');
const FraudReport = require('../src/models/FraudReport');
const Recruiter = require('../src/models/Recruiter');

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

const DAY = 24 * 60 * 60 * 1000;
let rows = [];
const rep = (reporter, email, extra = {}) => ({ reporterEmail: reporter, reportedEmail: email, reportedDomain: email.split('@')[1], status: 'pending', createdAt: new Date(), ...extra });
let boom = false;
FraudReport.find = (q) => {
  if (boom) throw new Error('db down');
  const out = rows.filter((r) => (!q.reportedEmail || r.reportedEmail === q.reportedEmail)
    && (!q.reportedDomain || r.reportedDomain === q.reportedDomain)
    && (!q.status || !q.status.$ne || r.status !== q.status.$ne)
    && (!q.createdAt || r.createdAt >= q.createdAt.$gte));
  const p = Promise.resolve(out);
  p.select = () => p; p.lean = () => p;
  return p;
};
FraudReport.countDocuments = async () => 0;
Recruiter.findOne = async () => null;
require.cache[require.resolve('../src/utils/domainAgeCheck')] = { id: 'x', filename: 'x', loaded: true, exports: { checkDomainAge: async () => ({ verified: true, registeredYear: 2015 }) } };
const senderReports = require('../src/services/senderReports');

(async () => {
  await t('one person is not enough; two different people mark the address as reported', async () => {
    rows = [rep('a@x.com', 'bad@scamco.io')];
    let r = await senderReports.lookup('bad@scamco.io');
    assert.strictEqual(r.people, 1); assert.strictEqual(r.reported, false);
    rows.push(rep('b@x.com', 'bad@scamco.io'));
    r = await senderReports.lookup('BAD@scamco.io');
    assert.strictEqual(r.people, 2); assert.strictEqual(r.reported, true);
  });
  await t('the same person reporting many times still counts once', async () => {
    rows = [rep('a@x.com', 'bad@scamco.io'), rep('A@x.com', 'bad@scamco.io'), rep('a@x.com', 'bad@scamco.io')];
    const r = await senderReports.lookup('bad@scamco.io');
    assert.strictEqual(r.people, 1); assert.strictEqual(r.reported, false);
  });
  await t('dismissed and year-old reports never count; a staff-confirmed report counts at once', async () => {
    rows = [rep('a@x.com', 'bad@scamco.io', { status: 'dismissed' }), rep('b@x.com', 'bad@scamco.io', { createdAt: new Date(Date.now() - 400 * DAY) })];
    assert.strictEqual((await senderReports.lookup('bad@scamco.io')).people, 0);
    rows.push(rep('c@x.com', 'bad@scamco.io', { status: 'confirmed' }));
    const r = await senderReports.lookup('bad@scamco.io');
    assert.strictEqual(r.people, 1); assert.strictEqual(r.confirmed, true); assert.strictEqual(r.reported, true);
  });
  await t('a company domain is reported at 3 people; free mail domains are never judged as a domain', async () => {
    rows = [rep('a@x.com', 'one@scamco.io'), rep('b@x.com', 'two@scamco.io'), rep('c@x.com', 'three@scamco.io')];
    let r = await senderReports.lookup('new@scamco.io');
    assert.strictEqual(r.domainPeople, 3); assert.strictEqual(r.domainReported, true); assert.strictEqual(r.reported, false);
    rows = [rep('a@x.com', 'one@gmail.com'), rep('b@x.com', 'two@gmail.com'), rep('c@x.com', 'three@gmail.com')];
    r = await senderReports.lookup('fresh@gmail.com');
    assert.strictEqual(r.domainPeople, 0); assert.strictEqual(r.domainReported, false);
  });
  await t('a lookup failure or a bad address returns "none" and never throws', async () => {
    boom = true;
    let r = await senderReports.lookup('bad@scamco.io');
    assert.strictEqual(r.reported, false); assert.strictEqual(r.people, 0);
    boom = false;
    r = await senderReports.lookup('not-an-email');
    assert.strictEqual(r.reported, false);
  });

  // the public checker returns the report summary for any address, member or not
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.session = { candidateId: 'c1' }; next(); });
  app.use('/api/email-checker', require('../src/routes/email-checker'));
  const server = http.createServer(app).listen(0);
  const check = async (email) => (await fetch(`http://127.0.0.1:${server.address().port}/api/email-checker/check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) })).json();
  await t('the checker shows reported-by-others for an address that has no PreCheckd account', async () => {
    rows = [rep('a@x.com', 'bad@scamco.io'), rep('b@x.com', 'bad@scamco.io')];
    const out = await check('bad@scamco.io');
    assert.strictEqual(out.reports.reported, true); assert.strictEqual(out.reports.people, 2);
    assert.ok(!JSON.stringify(out).includes('a@x.com'), 'reporter emails must never be returned');
    const clean = await check('hello@fine.com');
    assert.strictEqual(clean.reports.reported, false);
  });
  server.close();
  console.log(`\n${n} tests passed`);
})().catch((e) => { console.log('FAIL ' + e.message); process.exit(1); });
