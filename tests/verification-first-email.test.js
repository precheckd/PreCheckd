// Run: RESEND_API_KEY=re_test node tests/verification-first-email.test.js
// The first employer/school email goes out the moment a case starts (not a business day later), except to a guessed address.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const mongoose = require('mongoose');
const vc = require('../src/services/verificationCases');
const VerificationCase = require('../src/models/VerificationCase');
const Candidate = require('../src/models/Candidate');
const School = require('../src/models/School');
const Message = require('../src/models/Message');
const Notification = require('../src/models/Notification');
const emailService = require('../src/services/emailService');

let n = 0; let failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } }

const schoolId = new mongoose.Types.ObjectId();
let school = { _id: schoolId, registrarEmail: 'registrar@wgu.edu', registrarPhone: '', emailStatus: 'guessed' };
const cand = {
  _id: new mongoose.Types.ObjectId(), firstName: 'Ann', lastName: 'Lee', email: 'ann@x.com',
  releaseAuthorization: { version: 1, typedName: 'Ann Lee', acceptedAt: new Date('2026-11-01T00:00:00Z') },
  workHistory: [{ employerName: 'Testing Employer', jobTitle: 'test engineer', startDate: '2026-12', verified: false, contactChoice: 'verify_reference', manager: { name: 'Test Manager', email: 'boss@testing.co', phone: '' } },
                { employerName: 'No Contact Inc', jobTitle: 'dev', startDate: '2025-01', verified: false }],
  educationHistory: [{ schoolName: 'Western Governors University', degree: 'B.S.', graduationDate: '2022-05', schoolId, verified: false }],
  async save() {}, markModified() {},
};
Candidate.findById = async () => cand;
School.findById = async () => school;
Message.create = async () => ({}); Notification.create = async () => ({});
emailService.sendVerificationNoticeEmail = async () => {};
let failSend = false; const sent = [];
emailService.sendEmployerVerificationEmail = async (p) => { if (failSend) throw new Error('down'); sent.push(p); };
VerificationCase.create = async (d) => ({ log: [], ...d, _id: new mongoose.Types.ObjectId(), save: async function () {} });
VerificationCase.findOne = async () => null;
const emailStep = (c) => c.steps.find((s) => s.type === 'email' && s.day === 0);

(async () => {
  await t('a job case with the candidate\'s manager contact sends the first email as the case starts', async () => {
    sent.length = 0;
    const c = await vc.start(cand, 'workHistory', 0, {});
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].to, 'boss@testing.co');
    assert.ok(sent[0].confirmUrl && sent[0].confirmUrl.includes('/confirm-job/'));
    assert.ok(emailStep(c).doneAt instanceof Date);
    assert.ok(c.log.some((l) => /^Emailed boss@testing\.co \(day 0\)/.test(l.text)));
  });

  await t('the hourly run does not send that first email a second time', async () => {
    sent.length = 0;
    const c = await vc.start(cand, 'workHistory', 0, {});
    sent.length = 0;
    VerificationCase.find = async () => [c];
    const counts = await vc.runDue();
    assert.strictEqual(sent.length, 0); assert.strictEqual(counts.emails, 0);
  });

  await t('staff can type the contact on the start form and it goes out immediately too', async () => {
    sent.length = 0;
    await vc.start(cand, 'workHistory', 1, { email: 'hr@nocontact.com', name: 'HR' });
    assert.strictEqual(sent.length, 1); assert.strictEqual(sent[0].to, 'hr@nocontact.com');
  });

  await t('no contact email means nothing is sent, and the case waits for one', async () => {
    sent.length = 0;
    const c = await vc.start(cand, 'workHistory', 1, {});
    assert.strictEqual(sent.length, 0); assert.strictEqual(emailStep(c).doneAt, null);
    assert.ok(/Add an employer email/.test(vc.nextAction(c).label));
    // staff add one later: the next hourly run sends it
    c.contact.email = 'hr@nocontact.com'; VerificationCase.find = async () => [c];
    await vc.runDue();
    assert.strictEqual(sent.length, 1);
  });

  await t('a confirmed school address is emailed at once', async () => {
    school = { ...school, emailStatus: 'confirmed' }; sent.length = 0;
    const c = await vc.start(cand, 'educationHistory', 0, {});
    assert.strictEqual(sent.length, 1); assert.strictEqual(sent[0].to, 'registrar@wgu.edu');
    school = { ...school, emailStatus: 'guessed' };
  });

  await t('a guessed school address is held a business day so staff can check it, then goes out', async () => {
    sent.length = 0;
    const c = await vc.start(cand, 'educationHistory', 0, {});
    assert.strictEqual(c.contactStatus, 'guessed');
    assert.strictEqual(sent.length, 0); assert.strictEqual(emailStep(c).doneAt, null);
    assert.ok(/Check the guessed address/.test(vc.nextAction(c).label));
    c.startedAt = new Date('2026-12-07T16:00:00Z'); // Monday 11am in New York
    VerificationCase.find = async () => [c];
    await vc.runDue(new Date('2026-12-07T21:00:00Z').getTime()); // Monday afternoon: still held
    assert.strictEqual(sent.length, 0);
    await vc.runDue(new Date('2026-12-08T15:00:00Z').getTime()); // Tuesday morning: one business day on
    assert.strictEqual(sent.length, 1); assert.ok(emailStep(c).doneAt);
  });

  await t('staff confirming a guessed address releases it on the next run', async () => {
    sent.length = 0;
    const c = await vc.start(cand, 'educationHistory', 0, {});
    assert.strictEqual(sent.length, 0);
    c.contactStatus = 'confirmed'; VerificationCase.find = async () => [c];
    await vc.runDue();
    assert.strictEqual(sent.length, 1);
  });

  await t('if the send fails the case still starts and the hourly run tries again', async () => {
    failSend = true; sent.length = 0;
    const c = await vc.start(cand, 'workHistory', 0, {});
    assert.ok(c && c.status === 'outreach'); assert.strictEqual(emailStep(c).doneAt, null);
    failSend = false; VerificationCase.find = async () => [c];
    await vc.runDue();
    assert.strictEqual(sent.length, 1); assert.ok(emailStep(c).doneAt);
  });

  await t('new cases plan the first email for day 0 and keep the later days', () => {
    assert.deepStrictEqual(vc.SCHEDULE.map((s) => `${s.type}${s.day}`), ['email0', 'email3', 'call3', 'email5', 'call5', 'open7']);
  });

  console.log(`\n${n} tests passed`);
  if (failed) { console.log(failed + ' FAILED'); process.exit(1); }
})();
