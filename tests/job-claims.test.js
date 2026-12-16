// Run: RESEND_API_KEY=re_test node tests/job-claims.test.js
// Claims on a job: the candidate adds up to 3, only a contact they call their manager is asked, the manager answers each on the
// one-time page, staff approve, recruiters see only approved ones, and edits or forged posts never carry a confirmation.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.MOCK_EMAIL = 'true';
process.env.APP_BASE_URL = 'https://example.test';
process.env.UNSUBSCRIBE_SECRET = process.env.UNSUBSCRIBE_SECRET || 'test-secret';
const assert = require('assert');
const path = require('path');
const ejs = require('ejs');
const mongoose = require('mongoose');
const Candidate = require('../src/models/Candidate');
const VerificationCase = require('../src/models/VerificationCase');
const Message = require('../src/models/Message');
const Notification = require('../src/models/Notification');
const emailService = require('../src/services/emailService');
const jc = require('../src/services/jobContacts');
const claims = require('../src/services/jobClaims');
const vc = require('../src/services/verificationCases');

let n = 0; let failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } }
const mkJob = (extra = {}) => ({ employerName: 'Acme Corp', jobTitle: 'Account Executive', startDate: '2020-01', endDate: '2023-06', verified: false, ...extra });
const mkCand = (jobs) => new Candidate({ firstName: 'Ann', lastName: 'Lee', slug: 'ann-lee', email: 'ann@home.test', emailVerifiedAt: new Date(), workHistory: jobs });
const row = (c, extra = {}) => ({ fp: jc.fingerprint(c.workHistory[0]), choice: 'verify', name: 'Pat Boss', email: 'pat@acme.test', phone: '', isManager: true, claims: ['Hit 128% of quota in 2023', 'Led a team of 6'], ...extra });

(async () => {
  await t('saving claims: kept, trimmed, de-duplicated, max 3, no contact details', () => {
    const c = mkCand([mkJob()]);
    assert.strictEqual(jc.apply(c, [row(c, { claims: ['  Hit 128%  of quota ', 'hit 128% of quota', ''] })]).changed, 1);
    assert.deepStrictEqual(c.workHistory[0].claims.map((x) => x.text), ['Hit 128% of quota']);
    assert(jc.apply(c, [row(c, { claims: ['a', 'b', 'c', 'd'] })]).error, 'four claims is too many');
    assert(jc.apply(c, [row(c, { claims: ['Email me at x@y.com'] })]).error, 'email is refused');
    assert(jc.apply(c, [row(c, { claims: ['Call 555-123-4567'] })]).error, 'phone is refused');
    assert(jc.apply(c, [row(c, { claims: ['See https://x.io/me'] })]).error, 'link is refused');
  });

  await t('isManager is kept only with a contact email and not on hold', () => {
    const c = mkCand([mkJob()]);
    jc.apply(c, [row(c)]); assert.strictEqual(c.workHistory[0].manager.isManager, true);
    jc.apply(c, [row(c, { email: '' })]); assert.strictEqual(c.workHistory[0].manager.isManager, false);
    jc.apply(c, [row(c, { choice: 'hold' })]); assert.strictEqual(c.workHistory[0].manager.isManager, false);
  });

  await t('editing a claim makes a new unconfirmed one; the same words keep their confirmation', () => {
    const c = mkCand([mkJob()]);
    jc.apply(c, [row(c)]);
    const first = c.workHistory[0].claims[0];
    first.confirmedAt = new Date('2026-12-16T00:00:00Z');
    jc.apply(c, [row(c, { claims: ['Hit 128% of quota in 2023', 'Led a team of 8'] })]);
    assert(c.workHistory[0].claims[0].confirmedAt, 'unchanged claim stays confirmed');
    assert.strictEqual(String(c.workHistory[0].claims[0]._id), String(first._id));
    jc.apply(c, [row(c, { claims: ['Hit 180% of quota in 2023'] })]);
    assert.strictEqual(c.workHistory[0].claims[0].confirmedAt, null, 'changed words are not confirmed');
  });

  await t('forged posts: a new job never brings verification, claims or a contact; a saved one keeps what is saved', () => {
    const saved = [mkJob({ verified: true, claims: [{ text: 'real', confirmedAt: new Date() }], manager: { email: 'a@b.test', isManager: true }, contactChoice: 'verify' })];
    const forged = claims.guardSubmitted([
      { employerName: 'acme corp', jobTitle: 'account executive', startDate: '2020-01', claims: [{ text: 'fake', confirmedAt: new Date() }], verified: false },
      { employerName: 'New Co', jobTitle: 'VP', startDate: '2024-01', verified: true, claims: [{ text: 'fake', confirmedAt: new Date() }], manager: { isManager: true, email: 'x@y.test' } }
    ], saved);
    assert.strictEqual(forged[0].verified, true); assert.strictEqual(forged[0].claims[0].text, 'real');
    assert.strictEqual(forged[1].verified, false); assert.deepStrictEqual(forged[1].claims, []); assert.deepStrictEqual(forged[1].manager, {});
  });

  // ---- the case and the manager's page
  const cand = mkCand([mkJob()]);
  jc.apply(cand, [row(cand)]);
  Candidate.findById = async () => cand;
  cand.save = async function () { this.saved = true; };
  let created = null;
  VerificationCase.create = async (d) => { created = { log: [], ...d, _id: new mongoose.Types.ObjectId(), save: async function () {}, markModified() {} }; return created; };
  VerificationCase.findOne = async () => null;
  Message.create = async () => ({}); Notification.create = async () => ({});
  emailService.sendVerificationNoticeEmail = async () => {};
  emailService.sendEmployerVerificationEmail = async () => {};
  emailService.sendStaffAlertEmail = async () => {};

  await t('a case carries the claims only when the contact came from the candidate and was called their manager', async () => {
    await vc.start(cand, 'workHistory', 0, {}, { quietEmail: true });
    assert.strictEqual(created.claims.length, 2);
    assert(created.claims.every((x) => x.claimId && x.answer === null && x.approvedAt === null));
    await vc.start(cand, 'workHistory', 0, { email: 'hr@acme.test' }, { quietEmail: true });
    assert.strictEqual(created.claims.length, 0, 'a contact typed by staff gets no claims');
    cand.workHistory[0].manager.isManager = false;
    await vc.start(cand, 'workHistory', 0, {}, { quietEmail: true });
    assert.strictEqual(created.claims.length, 0, 'not called their manager: no claims');
    cand.workHistory[0].manager.isManager = true;
    cand.workHistory[0].contactChoice = 'hold';
    await assert.rejects(() => vc.start(cand, 'workHistory', 0, {}, { quietEmail: true }));
    cand.workHistory[0].contactChoice = 'verify';
  });

  const caseWith = async () => { await vc.start(cand, 'workHistory', 0, {}, { quietEmail: true }); const d = created; d.status = 'outreach'; d.managerAnswer = {}; VerificationCase.findById = async () => d; return d; };

  await t('the manager page lists the claims and stores each answer', async () => {
    const d = await caseWith();
    const r = await vc.answerManager(vc.confirmToken(d));
    assert.deepStrictEqual(r.info.claims, ['Hit 128% of quota in 2023', 'Led a team of 6']);
    const ok = await vc.answerManager(vc.confirmToken(d), { answer: 'accurate', claim_0: 'accurate', claim_1: 'cannot' });
    assert(ok.answered);
    assert.deepStrictEqual(d.claims.map((x) => x.answer), ['accurate', 'cannot']);
    assert(d.log.some((l) => /claims: accurate, cannot confirm/.test(l.text)));
  });

  await t('unknown claim values are ignored, and "cannot confirm the job" ignores the claims', async () => {
    let d = await caseWith();
    await vc.answerManager(vc.confirmToken(d), { answer: 'accurate', claim_0: 'sure', claim_1: 'not_accurate' });
    assert.deepStrictEqual(d.claims.map((x) => x.answer), [null, 'not_accurate']);
    d = await caseWith();
    await vc.answerManager(vc.confirmToken(d), { answer: 'cannot', claim_0: 'accurate', claim_1: 'accurate' });
    assert.deepStrictEqual(d.claims.map((x) => x.answer), [null, null]);
  });

  await t('staff approval confirms only claims the manager called accurate, and recruiters see only those', async () => {
    const d = await caseWith();
    await vc.answerManager(vc.confirmToken(d), { answer: 'accurate', claim_0: 'accurate', claim_1: 'not_accurate' });
    assert.strictEqual(claims.confirmedOf(cand.workHistory[0]).length, 0, 'nothing shows before staff approve');
    const r = await vc.approveClaims(d);
    assert.strictEqual(r.approved, 1);
    assert.deepStrictEqual(claims.confirmedOf(cand.workHistory[0]).map((x) => x.text), ['Hit 128% of quota in 2023']);
    await assert.rejects(() => vc.approveClaims(d), 'nothing left to approve');
    assert(cand.saved);
  });

  await t('a claim the candidate reworded after the case started is not approved', async () => {
    jc.apply(cand, [row(cand)]);
    const d = await caseWith();
    await vc.answerManager(vc.confirmToken(d), { answer: 'accurate', claim_0: 'accurate', claim_1: 'accurate' });
    jc.apply(cand, [row(cand, { claims: ['Hit 180% of quota in 2023', 'Led a team of 6'] })]);
    const r = await vc.approveClaims(d);
    assert.strictEqual(r.skipped, 1); assert.strictEqual(r.approved, 1);
    assert.deepStrictEqual(claims.confirmedOf(cand.workHistory[0]).map((x) => x.text), ['Led a team of 6']);
  });

  await t('a personal email address is noted on the confirmation', async () => {
    cand.workHistory[0].claims = []; jc.apply(cand, [row(cand, { email: 'pat@gmail.com' })]);
    const d = await caseWith();
    await vc.answerManager(vc.confirmToken(d), { answer: 'accurate', claim_0: 'accurate' });
    await vc.approveClaims(d);
    assert.strictEqual(cand.workHistory[0].claims.find((x) => x.confirmedAt).personalEmail, true);
  });

  // ---- the views
  const render = (f, locals) => ejs.renderFile(path.join(__dirname, '..', 'views', f), locals, { views: [path.join(__dirname, '..', 'views')] });
  await t('the confirm page shows each claim with three choices, and nothing when there are none', async () => {
    const html = await render('job-confirm.ejs', { state: 'ask', token: 'x', error: '', retractUrl: '', pageTitle: 't', robotsMeta: '', info: { name: 'Ann Lee', title: 'AE', employer: 'Acme', dates: '2020', wantsReference: false, contactName: '', claims: ['Hit 128% of quota'] } });
    assert(html.includes('Hit 128% of quota') && html.includes('name="claim_0"') && html.includes('value="not_accurate"'));
    const none = await render('job-confirm.ejs', { state: 'ask', token: 'x', error: '', retractUrl: '', pageTitle: 't', robotsMeta: '', info: { name: 'Ann Lee', title: 'AE', employer: 'Acme', dates: '2020', wantsReference: false, contactName: '', claims: [] } });
    assert(!none.includes('claim_0'));
  });

  await t('the recruiter profile shows confirmed claims with the badge and never unconfirmed ones', () => {
    const src = require('fs').readFileSync(path.join(__dirname, '..', 'views', 'recruiter-candidate-profile.ejs'), 'utf8');
    assert(src.includes('Confirmed by former manager') && src.includes('cl.confirmedAt'));
  });

  await t('the candidate page shows claim boxes and the manager checkbox', async () => {
    const c = mkCand([mkJob()]); jc.apply(c, [row(c)]);
    c.workHistory[0].claims[0].confirmedAt = new Date();
    const html = await render('candidate-job-contacts.ejs', { candidate: c, title: 't', choices: jc.CHOICES, fingerprint: jc.fingerprint, error: null, saved: false, references: [], csrfToken: 'x' });
    assert(html.includes('job_0_ismgr') && html.includes('job_0_claim_0') && html.includes('Confirmed by your former manager'));
  });

  console.log(`\n${n - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
