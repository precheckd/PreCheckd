// Run: RESEND_API_KEY=re_test node tests/inbound-sender-reports.test.js
// Candidate mail from a sender other people reported is still delivered, but carries the warning.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const MailMessage = require('../src/models/MailMessage');
const MailReport = require('../src/models/MailReport');
const InboundEmail = require('../src/models/InboundEmail');
const Suppression = require('../src/models/Suppression');
const Candidate = require('../src/models/Candidate');
const Recruiter = require('../src/models/Recruiter');
const FraudReport = require('../src/models/FraudReport');
const tracker = require('../src/services/applicationTracker');
const notifications = require('../src/services/notifications');

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

let reports = [];
FraudReport.find = (q) => { const out = reports.filter((r) => r.reportedEmail === q.reportedEmail || (q.reportedDomain && r.reportedDomain === q.reportedDomain)); const p = Promise.resolve(out); p.select = () => p; p.lean = () => p; return p; };
Suppression.findOne = async () => null;
MailReport.exists = async () => null;
InboundEmail.countDocuments = async () => 0;
InboundEmail.create = async (d) => ({ ...d, async save() {} });
Candidate.findById = async () => ({ _id: 'c1', email: 'me@example.com' });
Candidate.findOne = async () => null;
Recruiter.findOne = async () => null;
tracker.suggestFor = async () => null;
notifications.notify = () => {};
let stored = null;
MailMessage.updateOne = async (_f, update) => { stored = update.$setOnInsert; return { upsertedCount: 1 }; };
const { processRecipient } = require('../src/services/inboundEmail');

const alias = { _id: 'a1', namespace: 'candidate', ownerId: 'c1' };
const mail = (address) => ({ subject: 'Great opportunity', text: 'hello', headers: {}, from: address });
const rep = (who, email) => ({ reporterEmail: who, reportedEmail: email, reportedDomain: email.split('@')[1] });

(async () => {
  await t('mail from a sender reported by two people is delivered with the warning flag', async () => {
    reports = [rep('a@x.com', 'bad@scamco.io'), rep('b@x.com', 'bad@scamco.io')];
    const out = await processRecipient({ emailId: 'e1', full: mail('bad@scamco.io'), aliasRow: alias, sender: { address: 'bad@scamco.io', name: 'Bad' } });
    assert.strictEqual(out, 'delivered');
    assert.strictEqual(stored.senderReported, true); assert.strictEqual(stored.senderReportCount, 2);
  });
  await t('mail from a sender nobody reported carries no warning', async () => {
    reports = [];
    await processRecipient({ emailId: 'e2', full: mail('ok@fine.com'), aliasRow: alias, sender: { address: 'ok@fine.com', name: 'Ok' } });
    assert.strictEqual(stored.senderReported, false); assert.strictEqual(stored.senderReportCount, 0);
  });
  await t('one report is not enough to warn', async () => {
    reports = [rep('a@x.com', 'maybe@scamco.io')];
    await processRecipient({ emailId: 'e3', full: mail('maybe@scamco.io'), aliasRow: alias, sender: { address: 'maybe@scamco.io', name: 'M' } });
    assert.strictEqual(stored.senderReported, false); assert.strictEqual(stored.senderReportCount, 1);
  });
  await t('recruiter-side mail is never checked against candidate reports', async () => {
    reports = [rep('a@x.com', 'c@x.com'), rep('b@x.com', 'c@x.com')];
    Recruiter.findById = async () => ({ _id: 'r1', email: 'r@acme.com', accountTier: 'standard', isActive: true, isSuspended: false });
    await processRecipient({ emailId: 'e4', full: mail('c@x.com'), aliasRow: { _id: 'a2', namespace: 'recruiter', ownerId: 'r1' }, sender: { address: 'c@x.com', name: 'C' } });
    assert.strictEqual(stored.senderReported, false);
  });
  console.log(`\n${n} tests passed`);
})().catch((e) => { console.log('FAIL ' + e.stack); process.exit(1); });
