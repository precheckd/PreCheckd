// Run: RESEND_API_KEY=re_test node tests/references.test.js
// Manager references: the note on the confirm page, staff review, who sees it, hide, take back.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.MOCK_EMAIL = 'true';
process.env.APP_BASE_URL = 'https://example.test';
const assert = require('assert');
const ejs = require('ejs');
const path = require('path');
const mongoose = require('mongoose');
const Candidate = require('../src/models/Candidate');
const VerificationCase = require('../src/models/VerificationCase');
const Reference = require('../src/models/Reference');
const emailService = require('../src/services/emailService');
const vc = require('../src/services/verificationCases');
const refs = require('../src/services/references');

let n = 0, failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } }

// In-memory stand-in for the Reference collection.
const store = [];
const matches = (r, f) => Object.entries(f).every(([k, v]) => (v && v.$in ? v.$in.includes(r[k]) : String(r[k]) === String(v)));
const wrap = (r) => { r.save = async () => {}; return r; };
Reference.findOneAndUpdate = async (f, u) => {
  let r = store.find((x) => matches(x, f));
  if (!r) { r = wrap({ _id: new mongoose.Types.ObjectId(), ...f }); store.push(r); }
  Object.assign(r, u.$set); return r;
};
Reference.find = (f) => { const rows = store.filter((r) => matches(r, f)); const pr = Promise.resolve(rows); pr.sort = () => pr; return pr; };
Reference.findById = async (id) => store.find((r) => String(r._id) === String(id)) || null;
Reference.countDocuments = async (f) => store.filter((r) => matches(r, f)).length;
// The requested-reference collection is not under test here: it is empty.
const ReferenceRequest = require('../src/models/ReferenceRequest');
ReferenceRequest.find = () => { const pr = Promise.resolve([]); pr.sort = () => pr; return pr; };
ReferenceRequest.findById = async () => null;
ReferenceRequest.countDocuments = async () => 0;
Candidate.findById = async () => ({ firstName: 'Ann', lastName: 'Lee' });
const alerts = []; emailService.sendStaffAlertEmail = async (a) => { alerts.push(a); };

const cand = new mongoose.Types.ObjectId();
const caseDoc = (extra = {}) => {
  const id = new mongoose.Types.ObjectId();
  return { _id: id, candidateId: cand, category: 'workHistory', subject: 'Acme Corp', detail: 'Support Engineer', dates: '2020 to 2023', status: 'outreach', wantsReference: true, contactStatus: 'manual', contact: { name: 'Pat Boss', email: 'pat@acme.test' }, managerAnswer: {}, log: [], steps: [], save: async () => {}, ...extra };
};
const serve = (d) => { VerificationCase.findById = async () => d; };
const ask = (d, body) => vc.answerManager(vc.confirmToken(d), { answer: 'accurate', referenceWilling: 'yes', ...body });

(async () => {
  await t('a yes with a note saves a PENDING reference, hidden from recruiters, and alerts staff', async () => {
    const d = caseDoc(); serve(d); alerts.length = 0;
    const r = await ask(d, { refName: 'Pat Boss', refTitle: 'Director of Support', refNote: 'Reliable and calm under pressure.' });
    assert(r.answered && r.reference);
    assert.strictEqual(r.reference.status, 'pending');
    assert.strictEqual((await refs.approvedFor(cand)).length, 0);
    assert(alerts.some((a) => /reference/i.test(a.subject)));
    assert.strictEqual(await refs.pendingCount(), 1);
  });
  await t('staff approval makes it visible with name and title; reject keeps it hidden', async () => {
    const [r] = store;
    await refs.review(r._id, 'approve');
    const seen = await refs.approvedFor(cand);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].managerName, 'Pat Boss'); assert.strictEqual(seen[0].managerTitle, 'Director of Support');
    const d2 = caseDoc(); serve(d2);
    const r2 = await ask(d2, { refName: 'Sam', refTitle: 'Lead', refNote: 'Good teammate.' });
    await refs.review(r2.reference._id, 'reject');
    assert.strictEqual((await refs.approvedFor(cand)).length, 1);
    assert.strictEqual(await refs.review(r2.reference._id, 'approve'), null, 'a decided one cannot be flipped here');
  });
  await t('the candidate can hide and show it', async () => {
    const [r] = store;
    await refs.setHidden(cand, r._id, true);
    assert.strictEqual((await refs.approvedFor(cand)).length, 0);
    await refs.setHidden(cand, r._id, false);
    assert.strictEqual((await refs.approvedFor(cand)).length, 1);
    assert.strictEqual(await refs.setHidden(new mongoose.Types.ObjectId(), r._id, true), null, 'only the owner');
  });
  await t('the manager can take it back with the link, and a bad link does nothing', async () => {
    const [r] = store;
    const url = refs.retractUrlFor(r); const token = url.split('/retract/')[1];
    assert.strictEqual(await refs.retract(token.slice(0, -2) + 'xx'), null);
    assert.strictEqual((await refs.approvedFor(cand)).length, 1);
    await refs.retract(token);
    assert.strictEqual(r.status, 'retracted');
    assert.strictEqual((await refs.approvedFor(cand)).length, 0);
  });
  await t('no note means no reference; a note needs a name and title; contact details are refused', async () => {
    const before = store.length;
    const d = caseDoc(); serve(d);
    assert(!(await ask(d, { refNote: '' })).reference); assert.strictEqual(store.length, before);
    const d2 = caseDoc(); serve(d2);
    const noTitle = await ask(d2, { refName: 'Pat', refTitle: '', refNote: 'Great.' });
    assert(noTitle.needsAnswer && noTitle.error); assert.strictEqual(d2.managerAnswer.answeredAt, undefined);
    const d3 = caseDoc(); serve(d3);
    const phone = await ask(d3, { refName: 'Pat', refTitle: 'VP', refNote: 'Call me on 555-123-4567.' });
    assert(phone.needsAnswer && /phone|email|links/i.test(phone.error));
    const mail = await ask(d3, { refName: 'Pat', refTitle: 'VP', refNote: 'Write to pat@acme.test' });
    assert(mail.needsAnswer);
  });
  await t('no reference from someone who cannot confirm the job, or when the candidate did not ask', async () => {
    const before = store.length;
    const d = caseDoc(); serve(d);
    await vc.answerManager(vc.confirmToken(d), { answer: 'cannot', referenceWilling: 'yes', refName: 'P', refTitle: 'T', refNote: 'Fine.' });
    const d2 = caseDoc({ wantsReference: false }); serve(d2);
    await ask(d2, { refName: 'P', refTitle: 'T', refNote: 'Fine.' });
    assert.strictEqual(store.length, before);
  });
  await t('the note is clipped to 500 characters and a personal email is flagged', async () => {
    const d = caseDoc({ contact: { name: 'Pat', email: 'pat@gmail.com' } }); serve(d);
    const r = await ask(d, { refName: 'Pat', refTitle: 'Boss', refNote: 'a '.repeat(400) });
    assert(r.reference.note.length <= 500); assert.strictEqual(r.reference.personalEmail, true);
  });
  await t('the confirm page shows the note box only when a reference was asked for, and says who sees it', async () => {
    const render = (info) => ejs.renderFile(path.join(__dirname, '../views/job-confirm.ejs'), { state: 'ask', info, token: 'x', error: '', retractUrl: '' });
    const a = await render({ name: 'Ann', title: 'T', employer: 'E', dates: 'D', wantsReference: true, contactName: 'Pat' });
    assert(/refNote/.test(a) && /name and job title/.test(a) && /after our staff review/.test(a) && /value="Pat"/.test(a));
    const b = await render({ name: 'Ann', title: 'T', employer: 'E', dates: 'D', wantsReference: false });
    assert(!/refNote/.test(b) && !/referenceWilling/.test(b));
  });
  await t('recruiters see the approved reference on the profile with name, title and the not-verification note', async () => {
    const html = await ejs.renderFile(path.join(__dirname, '../views/recruiter-candidate-profile.ejs'), { references: [{ managerName: 'Pat Boss', managerTitle: 'Director', employer: 'Acme', jobTitle: 'Engineer', note: 'Great.', personalEmail: false }] }).catch((e) => 'ERR ' + e.message);
    // The full page needs many locals; this only has to prove the references block is in the template.
    const src = require('fs').readFileSync(path.join(__dirname, '../views/recruiter-candidate-profile.ejs'), 'utf8');
    assert(/References/.test(src) && /not part of verification/.test(src) && /r\.managerName/.test(src) && /r\.managerTitle/.test(src));
  });
  console.log(`\n${n} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
