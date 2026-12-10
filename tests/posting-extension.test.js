// Run: node tests/posting-extension.test.js
// Flat 60 days, urgent hires, the check-in email, extensions (first automatic, later ones reviewed), and the staff queue.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.SESSION_SECRET = 'test-secret';
process.env.MOCK_EMAIL = 'true';
process.env.DISABLE_JOB_NOTICES = 'true';
process.env.APP_BASE_URL = 'https://precheckd.test';
const assert = require('assert');
const path = require('path');
const http = require('http');
const ejs = require('ejs');
const express = require('express');
const expressLayouts = require('express-ejs-layouts');
const qs = require('qs');

const JobPosting = require('../src/models/JobPosting');
const JobDraft = require('../src/models/JobDraft');
JobDraft.find = () => { const p = Promise.resolve([]); p.sort = async () => []; return p; };
const JobApplication = require('../src/models/JobApplication');
const FinalistTest = require('../src/models/FinalistTest');
const Notification = require('../src/models/Notification');
const Recruiter = require('../src/models/Recruiter');
const ext = require('../src/services/postingExtension');
const outcome = require('../src/services/postingOutcome');
const pub = require('../src/services/publicJob');
const rules = require('../src/content/extensionReasons');
const { runOutcomeReminders } = require('../src/services/outcomeReminders');
const { outcomeGate } = require('../src/middleware/outcomeGate');

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

const DAY = 86400000;
const postings = [], apps = [], finalists = [], notes = [];
const matchPosting = (d, f) => Object.entries(f || {}).every(([k, v]) => {
  if (k === '$or') return v.some((o) => matchPosting(d, o));
  if (k === 'extensionRequest.status') return d.extensionRequest && d.extensionRequest.status === v;
  if (k === 'extensions.0') return (d.extensions || []).length > 0;
  if (v && typeof v === 'object' && v.$in) return v.$in.map(String).includes(String(d[k]));
  if (v && typeof v === 'object' && '$lt' in v) return new Date(d[k]).getTime() < new Date(v.$lt).getTime();
  return String(d[k]) === String(v);
});
JobPosting.find = async (f) => postings.filter((d) => matchPosting(d, f));
JobPosting.findById = async (id) => postings.find((d) => String(d._id) === String(id)) || null;
JobPosting.updateMany = async (f, set) => { const rows = postings.filter((d) => matchPosting(d, f)); rows.forEach((d) => Object.assign(d, set)); return { modifiedCount: rows.length }; };
JobPosting.countDocuments = async (f) => postings.filter((d) => matchPosting(d, f)).length;
Object.defineProperty(JobPosting.prototype, 'save', { configurable: true, writable: true, value: async function () {
  const bad = this.validateSync(); if (bad) throw bad;
  if (!postings.includes(this)) postings.push(this); return this; } });
// activity counts, from simple in-memory rows
const since = (v) => (v && v.$gte ? new Date(v.$gte).getTime() : 0);
JobApplication.countDocuments = async (f) => apps.filter((a) => {
  if (String(a.jobId) !== String(f.jobId)) return false;
  if (f.status && !f.status.$in.includes(a.status)) return false;
  if (f.appliedAt && new Date(a.appliedAt).getTime() < since(f.appliedAt)) return false;
  if (f['roleTestResult.takenAt'] && !(a.takenAt && new Date(a.takenAt).getTime() >= since(f['roleTestResult.takenAt']))) return false;
  if (f.stageChangedAt && !(a.stageChangedAt && new Date(a.stageChangedAt).getTime() >= since(f.stageChangedAt))) return false;
  return true;
}).length;
JobApplication.find = async () => [];
FinalistTest.countDocuments = async (f) => finalists.filter((x) => String(x.jobId) === String(f.jobId) && new Date(x.sentAt).getTime() >= since(f.sentAt)).length;
Notification.create = async (d) => { notes.push(d); return d; };
const recruiterDoc = { _id: '507f1f77bcf86cd799439011', firstName: 'Pat', lastName: 'Lee', email: 'pat@acme.test' };
Recruiter.findById = async () => recruiterDoc;

const ago = (days) => new Date(Date.now() - days * DAY);
const ahead = (days) => new Date(Date.now() + days * DAY);
function makePosting(over = {}) {
  const p = new JobPosting({
    recruiterId: recruiterDoc._id, status: 'open', source: 'precheckd', nickname: 'x', titleId: 'cloud-engineer', title: 'Cloud Engineer',
    skills: [{ key: 'linux', label: 'Linux', minLevel: 'Intermediate' }], seniorityLabel: 'Mid-level', hiringCompany: 'Acme', authorizedToRecruit: true,
    employmentType: 'full_time', openings: 1, arrangement: 'remote', relocation: false, travel: 'none', shift: 'daytime', basePayType: 'salary',
    baseMin: 100000, baseMax: 120000, payBasis: ['skill_level'], benefits: ['health'], goodFaithAt: new Date(), requirementsAttestedAt: new Date(),
    closeDate: ahead(8), startDate: ahead(90), startFirm: false,
    summary: 'Run our cloud platform with a small friendly team that ships every week.',
    responsibilities: ['Operate infrastructure', 'Improve pipelines', 'Respond to incidents'], createdAt: ago(52), ...over,
  });
  assert.strictEqual(p.validateSync(), undefined);
  postings.push(p); return p;
}
const reset = () => { postings.length = 0; apps.length = 0; finalists.length = 0; notes.length = 0; };
const NOON_ET = (offsetDays = 0) => { const d = new Date(Date.now() + offsetDays * DAY); d.setUTCHours(13, 0, 0, 0); return d; }; // 8-9am ET

(async () => {
  // ---- the check-in rule ----
  await t('check-in: due within 10 days of the close date, once per window, never for a posting open under 20 days', async () => {
    reset();
    const due = makePosting({ closeDate: ahead(9), createdAt: ago(51) });                // 60-day window, 9 days left
    assert.strictEqual(ext.checkInDue(due), true);
    assert.strictEqual(ext.checkInDue(makePosting({ closeDate: ahead(11), createdAt: ago(49) })), false); // 11 days left
    assert.strictEqual(ext.checkInDue(makePosting({ closeDate: ahead(4), createdAt: ago(10), urgent: true })), false); // 14-day window
    assert.strictEqual(ext.checkInDue(makePosting({ closeDate: ahead(10), createdAt: ago(10), urgent: true })), true); // 20-day window
    assert.strictEqual(ext.checkInDue(makePosting({ closeDate: ahead(9), status: 'closed' })), false);
    due.checkIn = { sentForClose: due.closeDate, sentAt: new Date() };
    assert.strictEqual(ext.checkInDue(due), false, 'already sent for this close date');
  });

  await t('the check-in job sends once, in the morning window, with the activity snapshot', async () => {
    reset();
    const p = makePosting({ closeDate: ahead(9), createdAt: ago(51) });
    makePosting({ closeDate: ahead(30), createdAt: ago(30) });                           // not due
    makePosting({ closeDate: ahead(3), createdAt: ago(5), urgent: true });               // short posting: no check-in
    apps.push({ jobId: p._id, status: 'applied', appliedAt: ago(5) }, { jobId: p._id, status: 'screening', appliedAt: ago(4), takenAt: ago(3) });
    const sent = [];
    const deliverCheckIn = async (r, post, info) => { sent.push({ id: String(post._id), left: info.daysLeft, applicants: info.snapshot.totalApplicants, tests: info.snapshot.testsSince }); };
    const night = new Date(); night.setUTCHours(3, 0, 0, 0);
    assert.strictEqual((await runOutcomeReminders({ now: night, deliverCheckIn })).outsideWindow, true);
    assert.strictEqual(sent.length, 0);
    const now = NOON_ET();
    const r = await runOutcomeReminders({ now, send: async () => {}, deliverCheckIn });
    await runOutcomeReminders({ now, send: async () => {}, deliverCheckIn });
    assert.strictEqual(r.checkedIn, 1);
    assert.strictEqual(sent.length, 1, 'once only');
    assert.deepStrictEqual(sent[0], { id: String(p._id), left: ext.daysLeftOf(p, now), applicants: 2, tests: 1 });
  });

  // ---- extending ----
  await t('a reason from the list is required; Other needs words', async () => {
    assert.ok(ext.validateExtension({}).errors.reason);
    assert.ok(ext.validateExtension({ reason: 'made_up' }).errors.reason);
    assert.ok(ext.validateExtension({ reason: 'other' }).errors.reasonNote);
    assert.deepStrictEqual(ext.validateExtension({ reason: 'other', reasonNote: 'Waiting on budget sign-off' }).errors, {});
    assert.deepStrictEqual(ext.validateExtension({ reason: 'still_screening' }).errors, {});
  });

  await t('the first extension is automatic: +60 days from the close date, with the reason on record', async () => {
    reset();
    const p = makePosting({ closeDate: ahead(5), createdAt: ago(55) });
    p.closeRemindersSent = [3];
    const before = p.closeDate;
    const r = await ext.requestExtension(p, { reason: 'offer_declined', reasonNote: '' });
    assert.deepStrictEqual(r, { applied: true });
    assert.strictEqual(p.extensions.length, 1);
    assert.strictEqual(p.extensions[0].kind, 'auto');
    assert.strictEqual(p.extensions[0].reason, 'offer_declined');
    const days = Math.round((new Date(p.closeDate) - new Date(before)) / DAY);
    assert.ok(days >= 59 && days <= 61, `about 60 days later, got ${days}`);
    assert.deepStrictEqual(Array.from(p.closeRemindersSent), [], 'reminders start over for the new close date');
    assert.ok(notes.some((x) => x.type === 'job_extended'));
    assert.strictEqual(p.status, 'open');
  });

  await t('extensions open only in the last 10 days or after the close date, never on a finished posting', async () => {
    reset();
    const early = makePosting({ closeDate: ahead(30), createdAt: ago(30) });
    assert.deepStrictEqual(await ext.requestExtension(early, { reason: 'still_screening', reasonNote: '' }), { error: 'too_early' });
    assert.strictEqual(early.extensions.length, 0);
    const closed = makePosting({ status: 'closed' });
    assert.deepStrictEqual(await ext.requestExtension(closed, { reason: 'still_screening', reasonNote: '' }), { error: 'not_extendable' });
  });

  await t('after the close date an extension reopens the posting for 60 days from today', async () => {
    reset();
    const p = makePosting({ status: 'awaiting_outcome', awaitingOutcomeAt: ago(2), closeDate: ago(2), createdAt: ago(62) });
    assert.deepStrictEqual(await ext.requestExtension(p, { reason: 'hard_to_fill', reasonNote: '' }), { applied: true });
    assert.strictEqual(p.status, 'open');
    assert.strictEqual(p.awaitingOutcomeAt, null);
    const days = Math.round((new Date(p.closeDate) - Date.now()) / DAY);
    assert.ok(days >= 59 && days <= 61, `got ${days}`);
    assert.strictEqual(pub.isOpenNow(p), true, 'candidates can apply again');
  });

  await t('a second extension is a request: nothing changes until staff approve', async () => {
    reset();
    const p = makePosting({ closeDate: ahead(6), createdAt: ago(114), extensions: [{ at: ago(54), reason: 'still_screening', kind: 'auto', closeBefore: ago(54), closeAfter: ahead(6) }] });
    const close = p.closeDate;
    assert.deepStrictEqual(await ext.requestExtension(p, { reason: 'client_deciding', reasonNote: '' }), { pending: true });
    assert.strictEqual(p.extensions.length, 1);
    assert.strictEqual(p.closeDate, close);
    assert.strictEqual(p.extensionRequest.status, 'pending');
    assert.deepStrictEqual(await ext.requestExtension(p, { reason: 'client_deciding', reasonNote: '' }), { error: 'already_pending' });
    assert.strictEqual(await ext.pendingCount(), 1);
    // approve
    assert.deepStrictEqual(await ext.approveExtension(p), { applied: true });
    assert.strictEqual(p.extensions.length, 2);
    assert.strictEqual(p.extensions[1].kind, 'approved');
    assert.strictEqual(p.extensions[1].reason, 'client_deciding');
    assert.strictEqual(p.extensionRequest.status, null);
    assert.strictEqual(await ext.pendingCount(), 0);
    assert.deepStrictEqual(await ext.approveExtension(p), { error: 'not_pending' });
  });

  await t('a denial gives the recruiter a plain reason, and the same window cannot be asked again', async () => {
    reset();
    const p = makePosting({ closeDate: ahead(6), createdAt: ago(114), extensions: [{ at: ago(54), reason: 'still_screening', kind: 'auto', closeBefore: ago(54), closeAfter: ahead(6) }] });
    await ext.requestExtension(p, { reason: 'still_screening', reasonNote: '' });
    assert.deepStrictEqual(await ext.denyExtension(p, { denyReason: 'other', denyNote: '' }), { error: 'need_text' });
    assert.deepStrictEqual(await ext.denyExtension(p, { denyReason: 'nope' }), { error: 'bad_reason' });
    const r = await ext.denyExtension(p, { denyReason: 'no_activity' });
    assert.strictEqual(r.denied, true);
    assert.match(r.text, /no applicant or screening activity/i);
    assert.strictEqual(p.extensionRequest.status, 'denied');
    assert.ok(notes.some((x) => x.type === 'job_extension_denied' && /no applicant or screening activity/i.test(x.message || x.text || JSON.stringify(x))));
    assert.deepStrictEqual(await ext.requestExtension(p, { reason: 'still_screening', reasonNote: '' }), { error: 'denied' });
    assert.strictEqual(p.extensions.length, 1, 'still the old close date');
  });

  await t('a pending request does not lock the recruiter out or let the posting auto-close', async () => {
    reset();
    const closed = makePosting({ status: 'awaiting_outcome', awaitingOutcomeAt: ago(20), closeDate: ago(20), createdAt: ago(140),
      extensions: [{ at: ago(80), reason: 'still_screening', kind: 'auto', closeBefore: ago(80), closeAfter: ago(20) }],
      extensionRequest: { status: 'pending', reason: 'still_screening', requestedAt: ago(1) } });
    assert.strictEqual(await outcome.awaitingPostingFor(recruiterDoc._id), null);
    assert.strictEqual(await outcome.autoCloseAbandoned({ alert: async () => {} }), 0);
    assert.strictEqual(closed.status, 'awaiting_outcome');
    closed.extensionRequest.status = 'denied';
    assert.ok(await outcome.awaitingPostingFor(recruiterDoc._id), 'once denied, the outcome is owed again');
  });

  // ---- staff queue ----
  await t('the review queue lists requests first, then extended postings in their last 10 days, with activity', async () => {
    reset();
    const old = (over) => makePosting({ createdAt: ago(114), extensions: [{ at: ago(54), reason: 'still_screening', kind: 'auto', closeBefore: ago(54), closeAfter: ahead(6) }], ...over });
    const watching = old({ closeDate: ahead(8), title: 'Watching One' });
    const pending = old({ closeDate: ahead(6), title: 'Pending One', extensionRequest: { status: 'pending', reason: 'offer_declined', requestedAt: ago(1) } });
    old({ closeDate: ahead(40), title: 'Far off' });                                         // not in the window
    makePosting({ closeDate: ahead(5), title: 'Never extended' });                            // first window: not reviewed
    apps.push({ jobId: pending._id, status: 'applied', appliedAt: ago(10) }, { jobId: pending._id, status: 'applied', appliedAt: ago(100) });
    finalists.push({ jobId: pending._id, sentAt: ago(3) });
    const rows = await ext.reviewQueue();
    assert.deepStrictEqual(rows.map((r) => r.posting.title), ['Pending One', 'Watching One']);
    assert.strictEqual(rows[0].pending, true);
    assert.strictEqual(rows[0].recruiter, 'Pat Lee (pat@acme.test)');
    assert.deepStrictEqual([rows[0].snapshot.applicantsSince, rows[0].snapshot.finalistsSince, rows[0].snapshot.totalApplicants, rows[0].snapshot.anyActivity], [1, 1, 2, true]);
    assert.strictEqual(rows[1].snapshot.anyActivity, false);
    assert.ok(watching);
    // the page renders both, flags "no activity", and has the buttons only for the request
    const html = await ejs.renderFile(path.join(__dirname, '..', 'views', 'internal-extension-review.ejs'),
      { rows, denyReasons: rules.DENY_REASONS, reasonLabel: ext.reasonLabel, error: '', csrfToken: 'tok' });
    assert.ok(html.includes('Pending One') && html.includes('Watching One'));
    assert.ok(html.includes('No activity since the last extension.'));
    assert.strictEqual((html.match(/Approve 60 more days/g) || []).length, 1);
    assert.ok(html.includes('An offer was declined and the search continues'));
  });

  // ---- what candidates see ----
  await t('candidates see total age, how many times it was extended and why; nothing on a posting never extended', async () => {
    reset();
    const plain = makePosting();
    assert.strictEqual(ext.publicSummary(plain), null);
    const p = makePosting({ createdAt: ago(84), extensions: [{ at: ago(24), reason: 'offer_declined', kind: 'auto', closeBefore: ago(24), closeAfter: ahead(36) }] });
    const s = ext.publicSummary(p);
    assert.strictEqual(s.line, 'Open 84 days. Extended once: An offer was declined and the search continues.');
    p.extensions.push({ at: ago(1), reason: 'other', reasonNote: 'Budget approved late', kind: 'approved', closeBefore: ago(1), closeAfter: ahead(59) });
    assert.strictEqual(ext.publicSummary(p).line, 'Open 84 days. Extended 2 times: Budget approved late.');
    assert.strictEqual(pub.publicShape(p).extension.count, 2);
    assert.strictEqual(pub.publicShape(makePosting({ urgent: true })).urgent, true);
  });

  // ---- the recruiter's pages ----
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.locals.stripePublishableKey = 'pk_test';
  app.use(expressLayouts);
  app.set('layout', 'layouts/main');
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => { req.session = { recruiterId: recruiterDoc._id }; res.locals.isAdminHost = false; next(); });
  app.use(outcomeGate());
  app.use('/recruiter-jobs', require('../src/routes/recruiter-jobs'));
  app.use((err, req, res, next) => { console.error(err); res.status(500).send('err'); });
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p) => fetch(base + p, { redirect: 'manual' });
  const post = (p, body = {}) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: qs.stringify(body) });

  await t('the extend page works for a recruiter whose posting just closed, even though the outcome gate is on', async () => {
    reset();
    const p = makePosting({ status: 'awaiting_outcome', awaitingOutcomeAt: ago(1), closeDate: ago(1), createdAt: ago(61) });
    const page = await get(`/recruiter-jobs/${p._id}/extend`);
    assert.strictEqual(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes('Need more time?') && html.includes('Still screening applicants') && html.includes('Extend 60 days'));
    assert.strictEqual((await get(`/recruiter-jobs/${p._id}`)).status, 302, 'other pages are still gated');
    const bad = await post(`/recruiter-jobs/${p._id}/extend`, {});
    assert.strictEqual(bad.status, 400);
    assert.ok((await bad.text()).includes('Choose the reason'));
    const ok = await post(`/recruiter-jobs/${p._id}/extend`, { reason: 'still_screening' });
    assert.strictEqual(ok.status, 302);
    assert.ok(ok.headers.get('location').includes('extended=1'));
    assert.strictEqual(p.status, 'open');
  });

  await t('a later request redirects with a "with us" message, and the page says so', async () => {
    reset();
    const p = makePosting({ closeDate: ahead(6), createdAt: ago(114), extensions: [{ at: ago(54), reason: 'still_screening', kind: 'auto', closeBefore: ago(54), closeAfter: ahead(6) }] });
    const r = await post(`/recruiter-jobs/${p._id}/extend`, { reason: 'offer_declined' });
    assert.strictEqual(r.status, 302);
    assert.ok(r.headers.get('location').includes('extendRequested=1'));
    assert.strictEqual(p.extensionRequest.status, 'pending');
    const again = await get(`/recruiter-jobs/${p._id}/extend`);
    assert.ok((await again.text()).includes('already with us'));
    const early = makePosting({ closeDate: ahead(40), createdAt: ago(20) });
    const e = await post(`/recruiter-jobs/${early._id}/extend`, { reason: 'still_screening' });
    assert.strictEqual(e.status, 409);
    assert.ok((await e.text()).includes('Extensions open 10 days before the close date'));
  });

  server.close();
  console.log(`\n${n} tests passed`);
})().catch((e) => { console.error('FAIL ' + (e && e.stack || e)); process.exit(1); });
