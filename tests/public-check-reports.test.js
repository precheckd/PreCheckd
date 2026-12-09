// Run: RESEND_API_KEY=re_test node tests/public-check-reports.test.js
// The public checker shows "reported by others" with no login, the page offers a Report button,
// and /fraud pre-fills the reported address safely.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const path = require('path');
const http = require('http');
const fs = require('fs');
const express = require('express');
const FraudReport = require('../src/models/FraudReport');
const Recruiter = require('../src/models/Recruiter');
require.cache[require.resolve('../src/utils/domainAgeCheck')] = { id: 'x', filename: 'x', loaded: true, exports: { checkDomainAge: async () => ({ verified: true, ageInDays: 900, registeredYear: 2022 }) } };
require.cache[require.resolve('../src/services/domainDns')] = { id: 'y', filename: 'y', loaded: true, exports: { check: async () => ({ mail: 'yes', web: 'yes' }) } };
require.cache[require.resolve('../src/services/domainSite')] = { id: 'z', filename: 'z', loaded: true, exports: Object.assign({}, require('../src/services/domainSite'), { check: async () => ({ status: 'live', host: 'x.com' }) }) };

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

let rows = [];
FraudReport.find = (q) => { const out = rows.filter((r) => r.reportedEmail === q.reportedEmail || (q.reportedDomain && r.reportedDomain === q.reportedDomain)); const p = Promise.resolve(out); p.select = () => p; p.lean = () => p; return p; };
Recruiter.findOne = () => { const p = Promise.resolve(null); p.select = () => p; return p; };
const rep = (who, email) => ({ reporterEmail: who, reportedEmail: email, reportedDomain: email.split('@')[1], status: 'pending', createdAt: new Date() });

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.use(express.json());
app.use(require('../src/routes/public-check'));
app.use('/fraud', require('../src/routes/fraud'));

(async () => {
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const check = async (email) => (await fetch(base + '/api/public-check', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '9.9.' + Math.floor(Math.random() * 250) + '.1' }, body: JSON.stringify({ email }) })).json();

  await t('no login needed: two different people reporting an address shows up in the public result', async () => {
    rows = [rep('a@x.com', 'bad@scamco.io'), rep('b@x.com', 'bad@scamco.io')];
    const out = await check('bad@scamco.io');
    assert.strictEqual(out.reports.reported, true); assert.strictEqual(out.reports.people, 2);
    assert.ok(!JSON.stringify(out).includes('a@x.com') && !JSON.stringify(out).includes('b@x.com'), 'reporter emails must never leave the server');
  });
  await t('an address nobody reported shows no warning, and one report alone is not shown as reported', async () => {
    rows = [rep('a@x.com', 'maybe@scamco.io')];
    assert.strictEqual((await check('maybe@scamco.io')).reports.reported, false);
    assert.strictEqual((await check('hello@fine.com')).reports.people, 0);
  });
  await t('the page script shows the report line and a Report this sender button that pre-fills the address', () => {
    const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'public-check.js'), 'utf8');
    assert.ok(js.includes('Report this sender') && js.includes("/fraud?reported=' + encodeURIComponent(d.email)"));
    assert.ok(js.includes('Reported to PreCheckd'));
    const logged = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'scam-check.js'), 'utf8');
    assert.ok(logged.includes('/fraud?reported='));
  });
  await t('/fraud pre-fills a valid reported address and ignores junk', async () => {
    let html = await (await fetch(base + '/fraud?reported=' + encodeURIComponent('Bad@ScamCo.io'))).text();
    assert.ok(html.includes('value="bad@scamco.io"'));
    html = await (await fetch(base + '/fraud?reported=' + encodeURIComponent('"><script>alert(1)</script>'))).text();
    assert.ok(!html.includes('<script>alert(1)'));
    html = await (await fetch(base + '/fraud')).text();
    assert.ok(!html.includes('value="bad@scamco.io"'));
  });
  server.close();
  console.log(`\n${n} tests passed`);
})().catch((e) => { console.log('FAIL ' + e.stack); process.exit(1); });
