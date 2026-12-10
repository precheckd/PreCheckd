// Run: node tests/recruiter-jobs-route.test.js
// Drives the recruiter job routes through a real Express app with the database layer stubbed (no MongoDB
// here). Saved postings are built as real JobPosting documents and schema-validated.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.DISABLE_JOB_NOTICES = 'true';
process.env.MOCK_EMAIL = 'true';
process.env.APP_BASE_URL = process.env.APP_BASE_URL || 'https://example.test';
const assert = require('assert');
const path = require('path');
const http = require('http');
const express = require('express');
const qs = require('qs');
const axios = require('axios');

const Recruiter = require('../src/models/Recruiter');
const JobPosting = require('../src/models/JobPosting');
const SkillAssessment = require('../src/models/SkillAssessment');
const CatalogRequest = require('../src/models/CatalogRequest');
const JobApplication = require('../src/models/JobApplication');
const FinalistTest = require('../src/models/FinalistTest');
FinalistTest.find = () => { const p = Promise.resolve([]); p.sort = () => p; return p; };
FinalistTest.exists = async () => null;
FinalistTest.countDocuments = async () => 0;

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

// ---- stubs ----
let recruiter = { _id: '507f1f77bcf86cd799439011', accountTier: 'standard', isActive: true, isIdentityVerified: true, isPhoneVerified: true, emailVerifiedAt: new Date(), facialRecognitionVerifiedAt: new Date(), isSuspended: false };
Recruiter.findById = async () => recruiter;
SkillAssessment.find = async () => [{ skills: [{ key: 'linux', label: 'Linux' }, { key: 'cloud', label: 'Cloud' }, { key: 'agile', label: 'Agile' }] }];
const saved = [];
JobPosting.create = async (doc) => {
  const p = new JobPosting(doc);
  const bad = p.validateSync();
  if (bad) throw bad;
  saved.push(p);
  return p;
};
JobPosting.find = () => { const p = Promise.resolve(saved.slice()); p.sort = async () => saved.slice(); return p; };
JobPosting.findById = async (id) => saved.find((p) => String(p._id) === String(id)) || null;
JobPosting.distinct = async () => ['Acme Corp', 'ACME corp', 'Acme Labs'];
const JobDraft = require('../src/models/JobDraft');
const drafts = [];
JobDraft.find = () => { const p = Promise.resolve(drafts.slice()); p.sort = async () => drafts.slice(); return p; };
JobDraft.findOne = async (q) => drafts.find((d) => String(d._id) === String(q._id) && String(d.recruiterId) === String(q.recruiterId)) || null;
JobDraft.countDocuments = async () => drafts.length;
JobDraft.create = async (doc) => { const d = new JobDraft(doc); drafts.push(d); return d; };
JobDraft.deleteOne = async (q) => { const i = drafts.findIndex((d) => String(d._id) === String(q._id)); if (i >= 0) drafts.splice(i, 1); return {}; };
Object.defineProperty(JobDraft.prototype, 'save', { value: async function () { return this; }, configurable: true, writable: true });
JobApplication.find = () => { const p = Promise.resolve([]); p.populate = async () => []; return p; };
JobApplication.countDocuments = async () => 0;
require('../src/models/JobInvite').find = async () => [];
require('../src/models/ConnectionRequest').find = () => { const p = Promise.resolve([]); p.populate = async () => []; return p; };
const catalogWrites = [];
CatalogRequest.updateOne = async (...args) => { catalogWrites.push(args); return {}; };
Object.defineProperty(JobPosting.prototype, 'save', { value: async function () { return this; }, configurable: true, writable: true });

let geocodeCalls = 0;
let geocodeMode = 'ok';
axios.get = async (url) => {
  geocodeCalls++;
  if (geocodeMode === 'fail') return { data: { result: { addressMatches: [] } } };
  return { data: { result: { addressMatches: [{ coordinates: { x: -71.0589, y: 42.3601 }, addressComponents: { city: 'BOSTON', state: 'MA' } }] } } };
};

// ---- app ----
const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use((req, res, next) => { req.session = { recruiterId: '507f1f77bcf86cd799439011' }; next(); });
app.use('/recruiter-jobs', require('../src/routes/recruiter-jobs'));

const soon = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const validForm = (over = {}) => ({
  skills: [{ key: 'linux', minLevel: 'Intermediate' }, { key: 'cloud', minLevel: 'none' }, { key: '', minLevel: '' }],
  titleId: 'devops-aws', title: 'DevOps (AWS)', nickname: 'Acme cloud', hiringCompany: 'Acme Corp', companyWebsite: 'acme.com', authorizedToRecruit: 'on',
  employmentType: 'full_time', openings: '1', arrangement: 'onsite', address: '1 Main St, Boston, MA',
  relocation: 'no', travel: 'none', shift: 'daytime', basePayType: 'salary', baseMin: '100000', baseMax: '120000',
  payBasis: ['skill_level'], benefits: ['health'], goodFaith: 'on',
  education: 'bachelor', certGroups: [['comptia-security-plus', 'isc2-cissp', '', '', ''], ['', '', '', '', ''], ['', '', '', '', '']], clearance: '',
  closeDate: soon(20), startDate: soon(40), startFirm: 'on', requirementsAttested: 'on', outcomeAck: 'on',
  summary: 'Run and improve our cloud platform with a small, friendly team that ships every week.',
  responsibilities: 'Operate cloud infrastructure\nImprove deploy pipelines\nRespond to incidents', team: '', growth: '',
  ...over,
});

(async () => {
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p) => fetch(base + p, { redirect: 'manual' });
  const post = (p, body, json) => fetch(base + p, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': json ? 'application/json' : 'application/x-www-form-urlencoded' },
    body: json ? JSON.stringify(body) : qs.stringify(body),
  });

  await t('an unverified email blocks posting, and the page says which check is missing', async () => {
    const saved = recruiter.emailVerifiedAt; recruiter.emailVerifiedAt = null;
    const res = await get('/recruiter-jobs/new');
    const html = await res.text();
    recruiter.emailVerifiedAt = saved;
    assert.strictEqual(res.status, 403);
    assert.ok(html.includes('not permitted to post jobs until their profile is fully verified') && html.includes('email'));
  });

  await t('GET /new shows the form with the skills we can test', async () => {
    const res = await get('/recruiter-jobs/new');
    const html = await res.text();
    assert.strictEqual(res.status, 200);
    assert.ok(html.includes('Post a job') && html.includes('<option value="linux"') && html.includes('name="skills[0][key]"'));
    assert.ok(html.includes('CompTIA Security+') && html.includes('Remote in Area'));
    assert.ok(html.includes('id="jp-paytip"') && html.includes('window.PAY_BENCH') && html.includes('"devops-aws"'));
    assert.ok(html.includes('name="urgent"') && html.includes('Every job stays open for 60 days'), 'urgent hire box and the 60 day line');
    assert.ok(!/Applications close\s*<input type="date" name="closeDate" value="[^"]*" >/.test(html), 'no close date picker unless urgent');
    if (process.env.DUMP_FORM) require('fs').writeFileSync(process.env.DUMP_FORM, html);
  });

  await t('GET /roles finds roles by typed title and flags testable skills', async () => {
    const data = await (await get('/recruiter-jobs/roles?q=devops%20aws')).json();
    assert.strictEqual(data.roles[0].id, 'devops-aws');
    assert.deepStrictEqual(data.roles[0].skills.map((x) => [x.key, x.testable]), [['aws', false], ['python', false], ['cloud', true]]);
    assert.deepStrictEqual((await (await get('/recruiter-jobs/roles?q=')).json()).roles, []);
  });

  await t('GET /companies de-duplicates by name', async () => {
    assert.deepStrictEqual((await (await get('/recruiter-jobs/companies?q=acme')).json()).companies, ['Acme Corp', 'Acme Labs']);
    assert.deepStrictEqual((await (await get('/recruiter-jobs/companies?q=a')).json()).companies, []);
  });

  await t('a valid on-site posting is saved with a private address, a geocoded rule and a public city', async () => {
    const res = await post('/recruiter-jobs/new', validForm());
    assert.strictEqual(res.status, 302, await res.clone().text());
    assert.match(res.headers.get('location'), /^\/recruiter-jobs\/[0-9a-f]{24}\?posted=1$/);
    assert.strictEqual(saved.length, 1);
    const p = saved[0];
    assert.strictEqual(p.title, 'DevOps (AWS)');
    assert.strictEqual(p.seniorityLabel, 'Mid-level');
    assert.strictEqual(p.address, '1 Main St, Boston, MA');
    assert.deepStrictEqual(Array.from(p.areaRule.point), [-71.0589, 42.3601]);
    assert.strictEqual(p.displayCity, 'Boston');
    assert.strictEqual(p.displayState, 'MA');
    assert.strictEqual(p.status, 'open');
    assert.strictEqual(p.source, 'precheckd');
    assert.strictEqual(p.certGroups[0].certs.length, 2);
    // the gate reads it correctly
    const g = p.toGateShape();
    assert.strictEqual(g.education, 3);
    assert.strictEqual(g.clearance, null);
    assert.deepStrictEqual(g.certGroups[0].map((c) => c.catalogId), ['comptia-security-plus', 'isc2-cissp']);
    assert.deepStrictEqual(g.areaRule.point, [-71.0589, 42.3601]);
    assert.strictEqual(g.startFirm, true);
    assert.ok(g.closeDate instanceof Date);
    const days = Math.round((p.closeDate - Date.now()) / 86400000);
    assert.ok(days >= 59 && days <= 61, `every posting closes about 60 days out, got ${days}`);
    assert.strictEqual(p.urgent, false);
  });

  await t('an urgent hire is saved with its short close date and a firm start', async () => {
    const before = saved.length;
    const res = await post('/recruiter-jobs/new', validForm({ urgent: 'on', closeDate: soon(14), startDate: soon(30), startFirm: 'on' }));
    assert.strictEqual(res.status, 302, await res.clone().text());
    assert.strictEqual(saved.length, before + 1);
    const p = saved[saved.length - 1];
    assert.strictEqual(p.urgent, true);
    const days = Math.round((p.closeDate - Date.now()) / 86400000);
    assert.ok(days >= 13 && days <= 15, `got ${days}`);
    saved.pop(); // keep the list as the later tests expect it
    const bad = await post('/recruiter-jobs/new', validForm({ urgent: 'on', closeDate: soon(14), startDate: soon(30), startFirm: undefined }));
    assert.strictEqual(bad.status, 400);
    assert.ok((await bad.text()).includes('needs a firm start date'));
    assert.strictEqual(saved.length, before);
  });

  await t('the new gate shape works end to end with the rules engine', async () => {
    const gate = require('../src/services/applyGate');
    const g = saved[0].toGateShape();
    const r = gate.evaluate({ verified: { email: true, phone: true, identity: true }, skills: [], areaMatch: null, shifts: [] }, g);
    const codes = r.blockers.map((b) => b.code);
    assert.ok(codes.includes('skill_missing') && codes.includes('education_missing') && codes.includes('cert_missing') && codes.includes('shift_missing') && codes.includes('area_unset'), codes.join());
  });

  await t('a remote-in-area posting by states saves without any lookup', async () => {
    geocodeCalls = 0;
    const res = await post('/recruiter-jobs/new', validForm({ arrangement: 'remote_in_area', areaReason: 'states', states: ['NY', 'NJ'], address: '' }));
    assert.strictEqual(res.status, 302, await res.clone().text());
    assert.strictEqual(geocodeCalls, 0);
    const p = saved[1];
    assert.deepStrictEqual(Array.from(p.areaRule.states), ['NY', 'NJ']);
    assert.strictEqual(p.areaLabel, 'NY and NJ');
    assert.strictEqual(p.address, '');
  });

  await t('a commission-only posting saves with base pay 0', async () => {
    const res = await post('/recruiter-jobs/new', validForm({ arrangement: 'remote', address: '', commissionOnly: 'on', basePayType: undefined, baseMin: undefined, baseMax: undefined, commissionMin: '20000', commissionAverage: '70000', commissionAck: 'on' }));
    assert.strictEqual(res.status, 302, await res.clone().text());
    const p = saved[2];
    assert.strictEqual(p.baseMax, 0);
    assert.strictEqual(p.commissionOnly, true);
    assert.strictEqual(p.commission.average, 70000);
    assert.ok(p.commissionAckAt instanceof Date);
  });

  await t('mistakes re-show the form with every problem and the recruiter\'s answers kept', async () => {
    const before = saved.length;
    const res = await post('/recruiter-jobs/new', validForm({ summary: 'Short', hiringCompany: 'Keep Me Inc', goodFaith: undefined, baseMax: '200000' }));
    const html = await res.text();
    assert.strictEqual(res.status, 400);
    assert.strictEqual(saved.length, before);
    assert.ok(html.includes('Please fix 3 things'), html.match(/Please fix[^<]*/));
    assert.ok(html.includes('value="Keep Me Inc"'));
    assert.ok(html.includes('at most 25% above'));
    assert.ok(html.includes('<option value="linux" selected>'));
    assert.ok(html.includes('name="title" id="jp-title"') && html.includes('name="titleId" id="jp-titleid"'));
    assert.ok(html.indexOf('1. Description') > 0 && html.indexOf('1. Description') < html.indexOf('2. Job title and skills') && html.indexOf('2. Job title and skills') < html.indexOf('3. Company'));
  });

  await t('contact details in the description are refused with the reason', async () => {
    const res = await post('/recruiter-jobs/new', validForm({ summary: 'Email me at jobs@acme.com for details about this great cloud role on our team today.' }));
    const html = await res.text();
    assert.strictEqual(res.status, 400);
    assert.ok(html.includes('Email addresses are not allowed'));
  });

  await t('an address that cannot be found is reported on the address field', async () => {
    geocodeMode = 'fail';
    const res = await post('/recruiter-jobs/new', validForm());
    const html = await res.text();
    geocodeMode = 'ok';
    assert.strictEqual(res.status, 400);
    assert.ok(html.includes('could not find that address'));
  });

  await t('a custom title no longer creates a catalog request or staff email', async () => {
    assert.strictEqual(catalogWrites.length, 0);
  });

  await t('POST /suggest returns skills from our list; short text and missing login are refused', async () => {
    const ok = await post('/recruiter-jobs/suggest', { summary: 'We need someone to run our Linux servers and manage the cloud environment day to day.', responsibilities: 'Patch Linux hosts' }, true);
    const data = await ok.json();
    assert.strictEqual(ok.status, 200); assert.ok(data.skills.some((x) => x.key === 'linux'));
    assert.ok(data.skills.every((x) => ['linux', 'agile', 'cloud', 'aws'].includes(x.key)));
    assert.strictEqual((await post('/recruiter-jobs/suggest', { summary: 'short' }, true)).status, 400);
  });

  await t('My postings lists them; the detail page shows the private address to its owner', async () => {
    const list = await (await get('/recruiter-jobs')).text();
    assert.ok(list.includes('DevOps (AWS)') && list.includes('Boston, MA') && list.includes('Acme Corp'));
    const detail = await get(`/recruiter-jobs/${saved[0]._id}?posted=1`);
    const html = await detail.text();
    assert.strictEqual(detail.status, 200);
    assert.ok(html.includes('Your job is posted') && html.includes('1 Main St, Boston, MA') && html.includes('CompTIA Security+, CISSP'));
    assert.ok(html.includes('equal opportunity employer') && html.includes('End this posting early'));
    assert.ok(html.includes('Starts ') && html.includes('(firm)'));
    const li = html.match(/href="(https:\/\/www\.linkedin\.com\/sharing\/share-offsite\/\?url=[^"]+)"[^>]*>Share on LinkedIn/);
    assert.ok(li, 'Share on LinkedIn button is there');
    assert.ok(li[1].includes(encodeURIComponent('https://precheckd.com/jobs/')) && !li[1].includes('1 Main St'));
    assert.ok(html.includes('target="_blank" rel="noopener noreferrer"'));
  });

  await t('someone else\'s posting and made-up ids are not found', async () => {
    saved[0].recruiterId = '507f1f77bcf86cd799439099';
    assert.strictEqual((await get(`/recruiter-jobs/${saved[0]._id}`)).status, 404);
    saved[0].recruiterId = '507f1f77bcf86cd799439011';
    assert.strictEqual((await get('/recruiter-jobs/not-an-id')).status, 404);
  });

  // ---- editing an open posting ----
  const editPath = () => `/recruiter-jobs/${saved[0]._id}/edit`;
  const editForm = (over = {}) => validForm({ commissionAck: undefined, ...over });

  await t('the edit form opens filled in, with the private address and a re-confirm note', async () => {
    const res = await get(editPath());
    const html = await res.text();
    assert.strictEqual(res.status, 200);
    assert.ok(html.includes('1 Main St, Boston, MA') && html.includes('Acme Corp') && html.includes('Save changes'));
    assert.ok(html.includes(`action="${editPath()}"`));
  });

  await t('saving an edit with the same address does not look the address up again', async () => {
    geocodeCalls = 0;
    const before = saved[0].areaRule.point.slice();
    const res = await post(editPath(), editForm({ baseMax: '125000' }));
    assert.strictEqual(res.status, 302);
    assert.ok(res.headers.get('location').endsWith('?saved=1'));
    assert.strictEqual(geocodeCalls, 0);
    assert.strictEqual(saved[0].baseMax, 125000);
    assert.deepStrictEqual(saved[0].areaRule.point.slice(), before);
    assert.ok(saved[0].editedAt instanceof Date);
    assert.deepStrictEqual(saved[0].edits.map((e) => e.parts), [['pay']]);
  });

  await t('a changed address is looked up again', async () => {
    geocodeCalls = 0;
    const res = await post(editPath(), editForm({ baseMax: '125000', address: '9 Elm St, Boston, MA' }));
    assert.strictEqual(res.status, 302);
    assert.ok(geocodeCalls >= 1);
    assert.strictEqual(saved[0].address, '9 Elm St, Boston, MA');
    assert.deepStrictEqual(saved[0].edits.map((e) => e.parts)[1], ['location']);
    await post(editPath(), editForm({ baseMax: '125000' })); // put it back
    assert.strictEqual(saved[0].address, '1 Main St, Boston, MA');
  });

  await t('saving with nothing changed says so and logs nothing', async () => {
    const count = saved[0].edits.length;
    const res = await post(editPath(), editForm({ baseMax: '125000' }));
    assert.strictEqual(res.status, 302);
    assert.ok(res.headers.get('location').endsWith('?saved=nochange'));
    assert.strictEqual(saved[0].edits.length, count);
  });

  await t('a mistake on the edit form re-shows it with the answers kept and saves nothing', async () => {
    const count = saved[0].edits.length;
    const res = await post(editPath(), editForm({ baseMax: '500000', summary: 'Email me at a@b.co for details of this role' }));
    const html = await res.text();
    assert.strictEqual(res.status, 400);
    assert.ok(html.includes('Save changes') && html.includes('500000'));
    assert.strictEqual(saved[0].edits.length, count);
    assert.strictEqual(saved[0].baseMax, 125000);
  });

  await t('commission must be confirmed again on every edit', async () => {
    const withCommission = editForm({ commissionEnabled: 'on', commissionMin: '5000', commissionAverage: '20000' });
    const res = await post(editPath(), withCommission);
    assert.strictEqual(res.status, 400);
    assert.ok((await res.text()).toLowerCase().includes('commission'));
    const ok = await post(editPath(), { ...withCommission, commissionAck: 'on' });
    assert.strictEqual(ok.status, 302);
    assert.strictEqual(saved[0].commission.average, 20000);
    assert.ok(saved[0].commissionAckAt instanceof Date);
  });

  await t('the detail page shows the edit button, the saved banner and the edit log', async () => {
    const html = await (await get(`/recruiter-jobs/${saved[0]._id}?saved=1`)).text();
    assert.ok(html.includes('Edit this posting') && html.includes('Changes saved.') && html.includes('Last edited'));
    assert.ok((await (await get(`/recruiter-jobs/${saved[0]._id}?saved=nochange`)).text()).includes('Nothing was changed.'));
  });

  await t('someone else\'s posting cannot be edited', async () => {
    saved[0].recruiterId = '507f1f77bcf86cd799439099';
    assert.strictEqual((await get(editPath())).status, 404);
    assert.strictEqual((await post(editPath(), editForm())).status, 404);
    saved[0].recruiterId = '507f1f77bcf86cd799439011';
  });

  await t('closing a posting', async () => {
    const res = await post(`/recruiter-jobs/${saved[0]._id}/outcome`, { kind: 'cancelled', reason: 'budget' });
    assert.strictEqual(res.status, 302);
    assert.strictEqual(saved[0].status, 'closed');
    assert.ok(saved[0].closedAt instanceof Date);
  });

  await t('a closed posting cannot be edited', async () => {
    const before = saved[0].baseMax;
    const g = await get(editPath());
    assert.strictEqual(g.status, 409);
    assert.ok((await g.text()).includes('can no longer be edited'));
    assert.strictEqual((await post(editPath(), editForm({ baseMax: '126000' }))).status, 409);
    assert.strictEqual(saved[0].baseMax, before);
    assert.ok(!(await (await get(`/recruiter-jobs/${saved[0]._id}`)).text()).includes('Edit this posting'));
  });

  await t('an unverified, inactive or suspended recruiter cannot post', async () => {
    const original = recruiter;
    for (const patch of [{ isIdentityVerified: false }, { isActive: false }, { isSuspended: true }, { accountTier: 'unverified_claim' }, { isPhoneVerified: false }]) {
      recruiter = { ...original, ...patch };
      const res = await get('/recruiter-jobs/new');
      assert.strictEqual(res.status, 403, JSON.stringify(patch));
      assert.ok((await res.text()).includes('Finish verification'));
      assert.strictEqual((await post('/recruiter-jobs/new', validForm())).status, 403);
    }
    recruiter = original;
  });

  await t('the posted email carries a real public link, not code', async () => {
    const logs = [];
    const orig = console.log; console.log = (...a) => { logs.push(a.join(' ')); };
    await post('/recruiter-jobs/new', validForm());
    await new Promise((r) => setTimeout(r, 50));
    console.log = orig;
    const mail = logs.join('\n');
    assert.ok(mail.includes('Your job is live') || mail.includes('Share the posting'));
    assert.ok(!mail.includes('=>') && /Share the posting: <a href="https:\/\/precheckd\.com\/jobs\//.test(mail), mail.slice(mail.indexOf('Share the posting'), mail.indexOf('Share the posting') + 200));
  });

  await t('the form is a wizard: every section is a step, with a review page', async () => {
    const html = await (await get('/recruiter-jobs/new')).text();
    assert.strictEqual((html.match(/class="jp-card jp-step"/g) || []).length, 7);
    assert.ok(html.includes('id="jp-nav"') && html.includes('/js/job-wizard.js') && html.includes('data-draft-url="/recruiter-jobs/draft"'));
    assert.ok(html.indexOf('/js/job-wizard.js') < html.indexOf('/js/job-form.js'));
  });

  await t('a draft is created on the first page that has something, then updated, listed and resumed', async () => {
    assert.deepStrictEqual(await (await post('/recruiter-jobs/draft', { _step: '1' })).json(), { ok: true, id: null });
    assert.strictEqual(drafts.length, 0);
    const a = await (await post('/recruiter-jobs/draft', { _step: '1', skills: [{ key: 'linux', minLevel: 'Intermediate' }], hiringCompany: 'Acme Corp' })).json();
    assert.ok(a.ok && a.id && drafts.length === 1);
    const b = await (await post('/recruiter-jobs/draft', { _draftId: a.id, _step: '3', skills: [{ key: 'linux', minLevel: 'Intermediate' }], hiringCompany: 'Acme Corp', nickname: 'Cloud hire' })).json();
    assert.strictEqual(b.id, a.id);
    assert.strictEqual(drafts.length, 1);
    assert.strictEqual(drafts[0].step, 3);
    assert.strictEqual(drafts[0].label, 'Cloud hire');
    const list = await (await get('/recruiter-jobs')).text();
    assert.ok(list.includes('Your drafts') && list.includes('Cloud hire') && list.includes(`/recruiter-jobs/new?draft=${a.id}`));
    const resumed = await (await get(`/recruiter-jobs/new?draft=${a.id}`)).text();
    assert.ok(resumed.includes('value="Acme Corp"') && resumed.includes('data-start="3"') && resumed.includes(`name="_draftId" value="${a.id}"`));
  });

  await t("someone else's draft id opens a blank form and cannot be overwritten", async () => {
    const other = '507f1f77bcf86cd799439099';
    drafts[0].recruiterId = other;
    const html = await (await get(`/recruiter-jobs/new?draft=${drafts[0]._id}`)).text();
    assert.ok(!html.includes('value="Acme Corp"'));
    const r = await (await post('/recruiter-jobs/draft', { _draftId: String(drafts[0]._id), _step: '2', hiringCompany: 'Hijack' })).json();
    assert.ok(r.ok && drafts.length === 2 && drafts[0].form.hiringCompany === 'Acme Corp');
    drafts.splice(1, 1);
    drafts[0].recruiterId = '507f1f77bcf86cd799439011';
  });

  await t('posting the job removes its draft; a draft can be deleted', async () => {
    const id = String(drafts[0]._id);
    const res = await post('/recruiter-jobs/new', { ...validForm(), _draftId: id });
    assert.strictEqual(res.status, 302);
    assert.strictEqual(drafts.length, 0);
    const d = await (await post('/recruiter-jobs/draft', { _step: '0', hiringCompany: 'Zed' })).json();
    assert.strictEqual(drafts.length, 1);
    assert.strictEqual((await post(`/recruiter-jobs/draft/${d.id}/delete`, {})).status, 302);
    assert.strictEqual(drafts.length, 0);
  });

  await t('a failed post keeps the draft id and the draft limit is 10', async () => {
    const d = await (await post('/recruiter-jobs/draft', { _step: '0', hiringCompany: 'Keep' })).json();
    const bad = await post('/recruiter-jobs/new', { ...validForm({ hiringCompany: '' }), _draftId: d.id });
    assert.strictEqual(bad.status, 400);
    assert.ok((await bad.text()).includes(`name="_draftId" value="${d.id}"`));
    assert.strictEqual(drafts.length, 1);
    for (let i = 0; i < 9; i++) await post('/recruiter-jobs/draft', { _step: '0', hiringCompany: 'D' + i });
    assert.strictEqual(drafts.length, 10);
    const over = await post('/recruiter-jobs/draft', { _step: '0', hiringCompany: 'Eleven' });
    assert.strictEqual(over.status, 409);
    drafts.length = 0;
  });

  server.close();
  console.log(`\n${n} tests passed`);
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
