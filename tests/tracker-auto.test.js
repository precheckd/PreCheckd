// Run: RESEND_API_KEY=re_test node tests/tracker-auto.test.js
// Automatic tracker updates: sure readings apply by themselves and can be undone; unsure ones wait.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.MOCK_EMAIL = 'true';
const assert = require('assert');
const mongoose = require('mongoose');
const Application = require('../src/models/Application');
const tracker = require('../src/services/applicationTracker');

let n = 0, failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } }

// In-memory stand-in for the Application collection.
let apps = [];
const owner = new mongoose.Types.ObjectId();
const makeApp = (o = {}) => {
  const a = {
    _id: new mongoose.Types.ObjectId(), candidateId: owner, company: 'Acme', roleTitle: 'Support Engineer', status: 'applied',
    senderDomain: 'acme.com', messageIds: [], mailIds: [], history: [{ at: new Date(), status: 'applied', by: 'created' }],
    notes: '', jobUrl: '', jobDescription: '', resumeUsed: '', interviewAt: null, ...o
  };
  a.save = async () => { if (!apps.includes(a)) apps.push(a); };
  return a;
};
Application.find = () => { const rows = apps.filter((a) => String(a.candidateId) === String(owner)); const p = Promise.resolve(rows); p.select = () => p; return p; };
Application.findOne = async (f) => apps.find((a) => String(a._id) === String(f._id)) || null;
Application.deleteOne = async (f) => { apps = apps.filter((a) => String(a._id) !== String(f._id)); };
// `new Application(...)` is a real Mongoose document; only its save() is replaced.
Application.prototype.save = async function save() { if (!apps.includes(this)) apps.push(this); };

const mailDoc = (suggestion, extra = {}) => ({
  _id: new mongoose.Types.ObjectId(), fromAddress: 'jobs@acme.com', receivedAt: new Date(), messageIdHeader: '<m1@acme.com>',
  suggestion: { state: 'pending', ...suggestion }, save: async () => {}, ...extra
});

const confirm = { fromAddress: 'jobs@acme.com', fromName: 'Acme Recruiting', subject: 'Your application to Support Engineer at Acme', textBody: 'Hi Ann, thank you for applying for the Support Engineer role at Acme. We received your application.' };
const interview = { fromAddress: 'pat@acme.com', fromName: 'Pat', subject: 'Interview with Acme', textBody: 'Hi Ann, we would like to schedule an interview for the Support Engineer role at Acme next week.' };
const rejection = { fromAddress: 'jobs@acme.com', fromName: 'Acme', subject: 'Update on your application', textBody: 'Unfortunately we have decided to move forward with other candidates for the Support Engineer role.' };

(async () => {
  await t('a clear application confirmation is marked to apply automatically', async () => {
    apps = [];
    const s = await tracker.suggestFor({ ownerId: owner, mail: confirm });
    assert.strictEqual(s.action, 'new_application');
    assert.strictEqual(s.auto, true);
    assert.strictEqual(s.status, 'applied');
  });

  await t('a clear rejection for a tracked job is marked automatic and keeps the way back', async () => {
    apps = [makeApp({ status: 'interviewing', history: [{ at: new Date(), status: 'interviewing', by: 'you' }] })];
    const s = await tracker.suggestFor({ ownerId: owner, mail: rejection });
    assert.strictEqual(s.action, 'status_change');
    assert.strictEqual(s.status, 'rejected');
    assert.strictEqual(s.auto, true);
  });

  await t('a step backwards is never applied or suggested', async () => {
    apps = [makeApp({ status: 'offer' })];
    assert.strictEqual(await tracker.suggestFor({ ownerId: owner, mail: interview }), null);
  });

  await t('a match on the company name alone is not sure enough, so it stays a suggestion', async () => {
    apps = [makeApp({ senderDomain: null })];
    const weak = { fromAddress: 'someone@other-domain.com', fromName: 'Pat', subject: 'Acme news', textBody: 'We would like to schedule an interview with Acme next week.' };
    const s = await tracker.suggestFor({ ownerId: owner, mail: weak });
    if (s) assert.strictEqual(s.auto, false);
  });

  await t('AUTO_TRACKER=off turns everything back into suggestions', async () => {
    apps = [];
    process.env.AUTO_TRACKER = 'off';
    const s = await tracker.suggestFor({ ownerId: owner, mail: confirm });
    delete process.env.AUTO_TRACKER;
    assert.strictEqual(s.auto, false);
    assert.strictEqual(s.state, 'pending');
  });

  await t('autoApply updates the entry, records who did it, and keeps the old status', async () => {
    const app = makeApp({ status: 'applied' });
    apps = [app];
    const mail = mailDoc({ action: 'status_change', kind: 'interview_request', company: 'Acme', role: 'Support Engineer', status: 'interviewing', applicationId: app._id, auto: true });
    const r = await tracker.autoApply({ ownerId: owner, mail });
    assert.ok(r.application, JSON.stringify(r));
    assert.strictEqual(app.status, 'interviewing');
    assert.strictEqual(app.history[app.history.length - 1].by, 'auto');
    assert.strictEqual(mail.suggestion.state, 'auto');
    assert.strictEqual(mail.suggestion.undoPrevStatus, 'applied');
  });

  await t('autoApply leaves a suggestion alone when it was not marked sure', async () => {
    const app = makeApp();
    apps = [app];
    const mail = mailDoc({ action: 'status_change', kind: 'rejection', company: 'Acme', status: 'rejected', applicationId: app._id, auto: false });
    const r = await tracker.autoApply({ ownerId: owner, mail });
    assert.ok(r.error);
    assert.strictEqual(app.status, 'applied');
    assert.strictEqual(mail.suggestion.state, 'pending');
  });

  await t('autoApply on a deleted entry fails safely and stays pending', async () => {
    apps = [];
    const mail = mailDoc({ action: 'status_change', kind: 'rejection', company: 'Acme', status: 'rejected', applicationId: new mongoose.Types.ObjectId(), auto: true });
    const r = await tracker.autoApply({ ownerId: owner, mail });
    assert.ok(r.error);
    assert.strictEqual(mail.suggestion.state, 'pending');
  });

  await t('undo puts the old status back and logs it', async () => {
    const app = makeApp({ status: 'applied' });
    apps = [app];
    const mail = mailDoc({ action: 'status_change', kind: 'interview_request', company: 'Acme', status: 'interviewing', applicationId: app._id, auto: true });
    await tracker.autoApply({ ownerId: owner, mail });
    const r = await tracker.undoAuto({ ownerId: owner, mail });
    assert.ok(r.ok, JSON.stringify(r));
    assert.strictEqual(app.status, 'applied');
    assert.strictEqual(mail.suggestion.state, 'undone');
    assert.strictEqual(app.history[app.history.length - 1].by, 'you');
  });

  await t('undo refuses when the member changed the entry afterwards', async () => {
    const app = makeApp({ status: 'applied' });
    apps = [app];
    const mail = mailDoc({ action: 'status_change', kind: 'interview_request', company: 'Acme', status: 'interviewing', applicationId: app._id, auto: true });
    await tracker.autoApply({ ownerId: owner, mail });
    app.status = 'offer';
    app.history.push({ at: new Date(), status: 'offer', by: 'you' });
    const r = await tracker.undoAuto({ ownerId: owner, mail });
    assert.strictEqual(r.error, 'changed_since');
    assert.strictEqual(app.status, 'offer');
    assert.strictEqual(mail.suggestion.state, 'auto');
  });

  await t('an automatically added entry can be undone while untouched, and not once it has notes', async () => {
    apps = [];
    const mail = mailDoc({ action: 'new_application', kind: 'application_received', company: 'Globex', role: 'Analyst', status: 'applied', auto: true });
    const r = await tracker.autoApply({ ownerId: owner, mail });
    assert.ok(r.application, JSON.stringify(r));
    assert.strictEqual(apps.length, 1);
    assert.strictEqual(apps[0].source, 'mail');
    const undone = await tracker.undoAuto({ ownerId: owner, mail });
    assert.ok(undone.ok, JSON.stringify(undone));
    assert.strictEqual(apps.length, 0);

    apps = [];
    const mail2 = mailDoc({ action: 'new_application', kind: 'application_received', company: 'Globex', role: 'Analyst', status: 'applied', auto: true });
    await tracker.autoApply({ ownerId: owner, mail: mail2 });
    apps[0].notes = 'Spoke to Sam';
    const blocked = await tracker.undoAuto({ ownerId: owner, mail: mail2 });
    assert.strictEqual(blocked.error, 'changed_since');
    assert.strictEqual(apps.length, 1);
  });

  await t('confirming a suggestion by hand still works as before', async () => {
    const app = makeApp({ status: 'applied' });
    apps = [app];
    const mail = mailDoc({ action: 'status_change', kind: 'interview_request', company: 'Acme', status: 'interviewing', applicationId: app._id, auto: false });
    const r = await tracker.acceptSuggestion({ ownerId: owner, mail });
    assert.ok(r.application);
    assert.strictEqual(mail.suggestion.state, 'accepted');
    assert.strictEqual(app.history[app.history.length - 1].by, 'mail');
  });

  console.log(`\n${n} tests passed${failed ? `, ${failed} FAILED` : ''}`);
  process.exit(failed ? 1 : 0);
})();
