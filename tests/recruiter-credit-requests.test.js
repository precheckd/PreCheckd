// Run: RESEND_API_KEY=re_test node tests/recruiter-credit-requests.test.js
// Recruiters ask for more job-title test credits; staff grant them by hand (packs are no longer sold).
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.MOCK_EMAIL = 'true';
const assert = require('assert');
const mongoose = require('mongoose');
const CreditRequest = require('../src/models/CreditRequest');
const Recruiter = require('../src/models/Recruiter');
const Notification = require('../src/models/Notification');
const emailService = require('../src/services/emailService');
const recruiterCredits = require('../src/services/recruiterCredits');
const candidateCredits = require('../src/services/candidateCredits');

let n = 0; let failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } }

let rows = []; const alerts = []; const notes = [];
CreditRequest.findOne = (q) => { const r = rows.find((x) => String(x.recruiterId) === String(q.recruiterId) && x.status === q.status); const p = Promise.resolve(r || null); p.sort = () => p; return p; };
CreditRequest.create = async (d) => { const r = { ...d, status: 'open', _id: new mongoose.Types.ObjectId(), grantedAmount: 0, staffNote: '', async save() {} }; rows.push(r); return r; };
CreditRequest.findById = async (id) => rows.find((x) => String(x._id) === String(id)) || null;
emailService.sendStaffAlertEmail = async (a) => { alerts.push(a); };
Notification.create = async (d) => { notes.push(d); return d; };
const recruiter = { _id: new mongoose.Types.ObjectId(), firstName: 'Dana', lastName: 'Lee', email: 'dana@acme.test', billing: { testCreditsGranted: 0 }, async save() { this.saved = (this.saved || 0) + 1; } };
Recruiter.findById = async () => recruiter;

(async () => {
  await t('a request needs a sensible amount and a reason, and staff are alerted', async () => {
    await assert.rejects(recruiterCredits.requestMore(recruiter, 0, 'need more tests'), (e) => e.code === 'bad_amount');
    await assert.rejects(recruiterCredits.requestMore(recruiter, 11, 'need more tests'), (e) => e.code === 'bad_amount');
    await assert.rejects(recruiterCredits.requestMore(recruiter, 3, '  '), (e) => e.code === 'no_reason');
    const r = await recruiterCredits.requestMore(recruiter, 3, 'Hiring four engineers this month');
    assert.strictEqual(r.amount, 3); assert.strictEqual(String(r.recruiterId), String(recruiter._id)); assert.ok(!r.candidateId);
    assert.ok(alerts[0].paragraphs[0].includes('dana@acme.test') && alerts[0].paragraphs[0].includes('Hiring four engineers'));
  });
  await t('only one request can wait at a time', async () => {
    await assert.rejects(recruiterCredits.requestMore(recruiter, 2, 'one more please'), (e) => e.code === 'open');
    const s = await recruiterCredits.summary(recruiter);
    assert.strictEqual(s.open.amount, 3);
  });
  await t('approving adds credits that never expire, tells the recruiter with the note, and closes the request', async () => {
    const id = rows[0]._id;
    await candidateCredits.decide(id, { grant: 5, note: 'Happy to help, good luck hiring!' }); // the staff route's entry point
    assert.strictEqual(rows[0].status, 'approved'); assert.strictEqual(rows[0].grantedAmount, 5);
    assert.strictEqual(recruiter.billing.testCreditsGranted, 5); assert.ok(recruiter.saved >= 1);
    const note = notes.find((x) => x.ownerType === 'recruiter');
    assert.ok(note.title.includes('5 more test credits') && note.title.includes('good luck hiring') && note.url === '/billing#credits');
    await assert.rejects(candidateCredits.decide(id, { grant: 1 }), (e) => e.code === 'closed');
  });
  await t('declining adds nothing and says so kindly', async () => {
    const r = await recruiterCredits.requestMore(recruiter, 2, 'just curious about more');
    await candidateCredits.decide(r._id, { grant: 0, note: '' });
    assert.strictEqual(r.status, 'declined'); assert.strictEqual(recruiter.billing.testCreditsGranted, 5);
    assert.ok(notes[notes.length - 1].title.includes('could not add credits this time'));
    const s = await recruiterCredits.summary(recruiter);
    assert.strictEqual(s.open, null);
  });
  await t('a request belongs to one person: a row with both or neither is invalid', async () => {
    const both = new CreditRequest({ candidateId: new mongoose.Types.ObjectId(), recruiterId: new mongoose.Types.ObjectId(), amount: 1, reason: 'x' });
    const none = new CreditRequest({ amount: 1, reason: 'x' });
    const one = new CreditRequest({ recruiterId: new mongoose.Types.ObjectId(), amount: 1, reason: 'x' });
    await assert.rejects(both.validate()); await assert.rejects(none.validate()); await one.validate();
  });

  console.log(`\n${n} tests passed`);
  if (failed) { console.log(failed + ' FAILED'); process.exit(1); }
})();
