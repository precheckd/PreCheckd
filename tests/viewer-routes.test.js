// Run: RESEND_API_KEY=re_test node tests/viewer-routes.test.js
// The free viewer tier over real HTTP (routes, session, gate, views), with the database and the outside world stubbed:
// open the emailed link, make the account, confirm the phone, land on the list, hit the wall, add by code, stop, and the
// candidate's own share page.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.MOCK_EMAIL = 'true';
process.env.MOCK_SMS = 'true';
process.env.APP_BASE_URL = 'https://example.test';
delete process.env.BILLING_ENABLED;
const assert = require('assert');
const path = require('path');
const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const qs = require('qs');
const oid = () => new mongoose.Types.ObjectId();

// Things the routes pick up when they load, replaced before they load.
require('../src/utils/domainAgeCheck').checkDomainAge = async () => ({ verified: false });
require('../src/utils/viewTracker').recordView = async () => {};
require('../src/utils/conversation').buildPane = async () => null;
require('../src/services/accountDeletion').previous = async () => null;
require('../src/services/skills').recruiterView = async () => null;
require('../src/services/references').approvedFor = async () => [];

const Candidate = require('../src/models/Candidate');
const Recruiter = require('../src/models/Recruiter');
const ConnectionRequest = require('../src/models/ConnectionRequest');
const ProfileInvite = require('../src/models/ProfileInvite');
const Message = require('../src/models/Message');
const Notification = require('../src/models/Notification');
const emailService = require('../src/services/emailService');
const invites = require('../src/services/profileInvites');
const viewerTier = require('../src/services/viewerTier');

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

// ---- stand-ins for the collections ----
const matches = (r, f) => Object.entries(f).every(([k, v]) => {
  if (v && typeof v === 'object' && !(v instanceof mongoose.Types.ObjectId) && !(v instanceof Date)) {
    if (v.$in) return v.$in.includes(r[k]);
    if (v.$nin) return !v.$nin.includes(r[k]);
    if (v.$ne !== undefined) return String(r[k]) !== String(v.$ne);
    if (v.$gte) return new Date(r[k]) >= new Date(v.$gte);
  }
  return String(r[k]) === String(v);
});
const chain = (arr, join) => { const p = Promise.resolve(join ? join(arr) : arr); p.sort = () => p; p.limit = () => p; p.select = () => p; p.populate = () => p; return p; };
const wrap = (r) => { r.save = async () => {}; return r; };
let invs = [], conns = [], recruiters = [], candidates = [];
const ann = wrap({ _id: oid(), firstName: 'Ann', lastName: 'Lee', email: 'ann@home.test', slug: 'ann-lee', isPhoneVerified: true, isIdentityVerified: true, emailVerifiedAt: new Date(), billing: {}, inviteCode: null, workHistory: [{ jobTitle: 'Support Engineer', employerName: 'Acme', startDate: '2020' }], educationHistory: [], certifications: [] });
const bob = wrap({ _id: oid(), firstName: 'Bob', lastName: 'Ray', email: 'bob@home.test', slug: 'bob-ray', isPhoneVerified: true, isIdentityVerified: true, billing: {}, inviteCode: 'BOBB2345', workHistory: [], educationHistory: [], certifications: [] });
const carol = wrap({ _id: oid(), firstName: 'Carol', lastName: 'Diaz', email: 'carol@home.test', slug: 'carol-diaz', isPhoneVerified: true, isIdentityVerified: true, billing: {}, inviteCode: 'CARO2345', workHistory: [], educationHistory: [], certifications: [] });
candidates.push(ann, bob, carol);

ProfileInvite.create = async (d) => { const r = wrap({ _id: oid(), status: 'sent', optOutAll: false, createdAt: new Date(), ...d }); invs.push(r); return r; };
ProfileInvite.exists = async (f) => (invs.some((r) => matches(r, f)) ? { _id: 1 } : null);
ProfileInvite.countDocuments = async (f) => invs.filter((r) => matches(r, f)).length;
ProfileInvite.findOne = async (f) => invs.find((r) => matches(r, f)) || null;
ProfileInvite.findById = async (id) => invs.find((r) => String(r._id) === String(id)) || null;
ProfileInvite.find = (f) => chain(invs.filter((r) => matches(r, f)));
ProfileInvite.updateMany = async (f, u) => { invs.filter((r) => matches(r, f)).forEach((r) => Object.assign(r, u.$set)); };
ProfileInvite.deleteOne = async (f) => { invs = invs.filter((r) => !matches(r, f)); };
ConnectionRequest.create = async (d) => { const r = wrap({ _id: oid(), createdAt: new Date(), ...d }); conns.push(r); return r; };
ConnectionRequest.exists = async (f) => (conns.some((r) => matches(r, f)) ? { _id: 1 } : null);
ConnectionRequest.find = (f) => chain(conns.filter((r) => matches(r, f)).sort((a, b) => b.createdAt - a.createdAt),
  (rows) => rows.map((r) => ({ ...r, candidateId: candidates.find((c) => String(c._id) === String(r.candidateId)) || r.candidateId })));
ConnectionRequest.findById = (id) => {
  const r = conns.find((x) => String(x._id) === String(id)) || null;
  const p = Promise.resolve(r);
  p.populate = () => Promise.resolve(r && { ...r, candidateId: candidates.find((c) => String(c._id) === String(r.candidateId)) });
  return p;
};
Recruiter.findOne = (f) => { const r = recruiters.find((x) => matches(x, f)) || null; const p = Promise.resolve(r); p.select = () => p; return p; };
Recruiter.findById = async (id) => recruiters.find((x) => String(x._id) === String(id)) || null;
Recruiter.create = async (d) => { const r = wrap({ _id: oid(), isActive: false, isSuspended: false, ...d }); recruiters.push(r); return r; };
Recruiter.deleteOne = async (f) => { recruiters = recruiters.filter((r) => !matches(r, f)); };
Recruiter.findByIdAndUpdate = async (id, u) => { const r = recruiters.find((x) => String(x._id) === String(id)); Object.assign(r, u); return r; };
Candidate.exists = async (f) => (candidates.some((c) => matches(c, f)) ? { _id: 1 } : null);
Candidate.findOne = (f) => { const c = candidates.find((x) => matches(x, f)) || null; const p = Promise.resolve(c); p.select = () => p; return p; };
Candidate.findById = (id) => { const c = candidates.find((x) => String(x._id) === String(id)) || null; const p = Promise.resolve(c); p.select = () => p; return p; };
Message.aggregate = async () => [];
Notification.create = async () => ({});

const mails = [];
emailService.sendProfileInviteEmail = async (a) => { mails.push(a); };

// ---- the app: the real gate and routes, a session we can swap, and the same "who is this" step app.js does ----
const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
let session = {};
app.use(async (req, res, next) => {
  req.session = session;
  req.viewerLimited = false;
  if (session.recruiterId) {
    const r = recruiters.find((x) => String(x._id) === session.recruiterId);
    req.viewerLimited = viewerTier.isLimited(r);
  }
  next();
});
app.use(require('../src/middleware/viewerGate').gate);
app.use('/viewer', require('../src/routes/viewer'));
app.use('/api/founding-recruiter', require('../src/routes/founding-recruiter'));
app.use('/candidate', require('../src/routes/candidate-share'));
app.get('/candidate-search', (req, res) => res.send('the real search page'));
app.get('/connections', (req, res) => res.send('connections list'));

(async () => {
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p) => fetch(base + p, { redirect: 'manual' });
  const postJson = (p, body) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const postForm = (p, body) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: qs.stringify(body || {}) });

  // Ann invites Pat.
  ann.inviteCode = null;
  const sent = await invites.create(ann, { name: 'Pat Boss', email: 'pat@acme.test', message: 'Hope you are well', consent: 'yes' });
  assert.ok(sent.invite, sent.error);
  const token = mails[0].url.split('/viewer/i/')[1];
  const join = { firstName: 'Pat', lastName: 'Boss', company: 'Acme', phone: '(555) 555-0123', password: 'longenough1', acceptTerms: 'yes' };

  await t('the emailed link shows the join page with the invited address locked in', async () => {
    session = {};
    const res = await get(`/viewer/i/${token}`);
    const html = await res.text();
    assert.strictEqual(res.status, 200);
    assert.ok(html.includes('Ann Lee invited you to see their verified profile'));
    assert.ok(html.includes('value="pat@acme.test" readonly'));
  });

  await t('a bad link is a 404 and says nothing about anyone', async () => {
    const res = await get('/viewer/i/not-a-real-token');
    assert.strictEqual(res.status, 404);
    assert.ok((await res.text()).includes('Link not found'));
  });

  await t('signup needs the terms, a long enough password and a US phone', async () => {
    session = {};
    assert.strictEqual((await postJson(`/viewer/i/${token}/join`, { ...join, acceptTerms: '' })).status, 400);
    assert.strictEqual((await postJson(`/viewer/i/${token}/join`, { ...join, password: 'short' })).status, 400);
    assert.strictEqual((await postJson(`/viewer/i/${token}/join`, { ...join, phone: '+44 20 7946 0958' })).status, 400);
    assert.strictEqual(recruiters.length, 0);
  });

  await t('signup makes a free viewer account for the invited email and starts the phone check', async () => {
    session = {};
    const res = await postJson(`/viewer/i/${token}/join`, join);
    const body = await res.json();
    assert.strictEqual(res.status, 200, JSON.stringify(body));
    assert.ok(body.success);
    assert.strictEqual(recruiters.length, 1);
    const r = recruiters[0];
    assert.strictEqual(r.email, 'pat@acme.test');
    assert.strictEqual(r.accountTier, 'viewer');
    assert.strictEqual(r.isActive, false);
    assert.strictEqual(r.isIdentityVerified, false);
    assert.strictEqual(r.isPhoneVerified, false);
    assert.ok(r.emailVerifiedAt && r.termsAcceptedAt);
    assert.notStrictEqual(r.passwordHash, 'longenough1');
    assert.strictEqual(session.recruiterId, String(r._id));
    assert.ok(session.phoneVerificationCode);
  });

  await t('nothing is shared until the phone is confirmed', async () => {
    const res = await postJson(`/viewer/i/${token}/finish`);
    assert.strictEqual(res.status, 400);
    assert.strictEqual(conns.length, 0);
  });

  await t('the same signup cannot be run twice for one address', async () => {
    const other = {};
    const keep = session; session = other;
    const res = await postJson(`/viewer/i/${token}/join`, join);
    assert.strictEqual(res.status, 400);
    session = keep;
    assert.strictEqual(recruiters.length, 1);
  });

  await t('confirming the phone and finishing gives them the candidate and tells Ann', async () => {
    const v = await postJson('/api/founding-recruiter/verify-phone', { code: '123456' });
    assert.strictEqual(v.status, 200);
    assert.strictEqual(recruiters[0].isPhoneVerified, true);
    const f = await postJson(`/viewer/i/${token}/finish`);
    const body = await f.json();
    assert.strictEqual(f.status, 200, JSON.stringify(body));
    assert.strictEqual(body.redirect, '/viewer?done=welcome');
    assert.strictEqual(conns.length, 1);
    assert.strictEqual(conns[0].status, 'accepted');
    assert.strictEqual(conns[0].viaInvite, true);
    assert.strictEqual(invs[0].status, 'joined');
  });

  await t('their home lists Ann with an unverified-ID free account upgrade card, and the code box', async () => {
    const res = await get('/viewer?done=welcome');
    const html = await res.text();
    assert.strictEqual(res.status, 200);
    assert.ok(html.includes('Ann Lee'));
    assert.ok(html.includes('You are in.'));
    assert.ok(html.includes('action="/viewer/add"'));
    assert.ok(html.includes('See what upgrading unlocks'));
  });

  await t('Ann\'s profile opens as the limited copy: upgrade links, no request form', async () => {
    const res = await get(`/viewer/candidate/${conns[0]._id}`);
    const html = await res.text();
    assert.strictEqual(res.status, 200);
    assert.ok(html.includes('Ann Lee') && html.includes('Support Engineer'));
    assert.ok(html.includes('Verify and upgrade to request access'));
    assert.ok(!html.includes('request-full-access'));
  });

  await t('another recruiter cannot open Pat\'s connection', async () => {
    const keep = session;
    const mallory = wrap({ _id: oid(), firstName: 'Mal', lastName: 'Lory', email: 'mal@acme.test', accountTier: 'viewer', isPhoneVerified: true, billing: {} });
    recruiters.push(mallory);
    session = { recruiterId: String(mallory._id) };
    assert.strictEqual((await get(`/viewer/candidate/${conns[0]._id}`)).status, 403);
    session = keep;
  });

  await t('the wall: search sends them to the upgrade page, the normal profile link goes to the limited copy, connections still opens', async () => {
    const search = await get('/candidate-search');
    assert.strictEqual(search.status, 302);
    assert.strictEqual(search.headers.get('location'), '/viewer/upgrade');
    const normal = await get(`/recruiter-dashboard/requests/${conns[0]._id}/candidate?tab=messages`);
    assert.strictEqual(normal.headers.get('location'), `/viewer/candidate/${conns[0]._id}?tab=messages`);
    assert.strictEqual((await get('/connections')).status, 200);
    const up = await get('/viewer/upgrade');
    assert.strictEqual(up.status, 200);
    assert.ok((await up.text()).includes('href="/billing"'));
  });

  await t('a second candidate is added by typing their code, and a wrong code gives a message', async () => {
    const ok = await postForm('/viewer/add', { code: 'bobb-2345' });
    assert.strictEqual(ok.status, 302);
    assert.strictEqual(ok.headers.get('location'), '/viewer?done=added');
    assert.strictEqual(conns.length, 2);
    assert.strictEqual(String(conns[1].candidateId), String(bob._id));
    const bad = await postForm('/viewer/add', { code: 'ZZZZ9999' });
    assert.ok(decodeURIComponent(bad.headers.get('location')).includes('could not find that code'));
    const home = await (await get('/viewer')).text();
    assert.ok(home.includes('Ann Lee') && home.includes('Bob Ray'));
  });

  await t('someone logged out is sent to log in, not shown a list', async () => {
    const keep = session; session = {};
    const res = await get('/viewer');
    assert.strictEqual(res.status, 302);
    assert.strictEqual(res.headers.get('location'), '/login');
    session = keep;
  });

  await t('an existing recruiter who opens a new link while logged in gets the candidate on the spot', async () => {
    const sent2 = await invites.create(carol, { name: 'Pat Boss', email: 'pat@acme.test', consent: 'yes' });
    assert.ok(sent2.invite, sent2.error);
    const t2 = mails[mails.length - 1].url.split('/viewer/i/')[1];
    assert.strictEqual(mails[mails.length - 1].existingAccount, true);
    const before = conns.length;
    const res = await get(`/viewer/i/${t2}`);
    assert.strictEqual(res.status, 302);
    assert.strictEqual(res.headers.get('location'), '/viewer?done=added');
    assert.strictEqual(conns.length, before + 1);
    // logged out, the same link asks them to log in and shows the code
    const keep = session; session = {};
    const page = await (await get(`/viewer/i/${t2}`)).text();
    assert.ok(page.includes('already have a PreCheckd recruiter account') && page.includes('CARO-2345'));
    session = keep;
  });

  await t('stopping needs a button press, then no more invitations can be sent to that address', async () => {
    const keep = session; session = {};
    const ask = await get(`/viewer/i/${token}/stop`);
    assert.ok((await ask.text()).includes('Stop these invitations?'));
    assert.ok(invs.every((i) => !i.optOutAll), 'opening the stop page must not stop anything');
    const done = await postForm(`/viewer/i/${token}/stop`);
    assert.ok((await done.text()).includes('Done. No more emails.'));
    assert.ok(invs.filter((i) => i.toEmail === 'pat@acme.test').every((i) => i.optOutAll));
    session = keep;
    const again = await invites.create(ann, { name: 'Pat Boss', email: 'pat@acme.test', consent: 'yes' });
    assert.ok(again.error && /cannot send/i.test(again.error));
  });

  // ---- the candidate side ----
  await t('Ann\'s share page needs her own login', async () => {
    session = {};
    assert.strictEqual((await get('/candidate/ann-lee/share')).status, 403);
    session = { candidateId: String(bob._id) };
    assert.strictEqual((await get('/candidate/ann-lee/share')).status, 403);
  });

  await t('Ann sees her code, who has access, and what she sent', async () => {
    session = { candidateId: String(ann._id) };
    const res = await get('/candidate/ann-lee/share');
    const html = await res.text();
    assert.strictEqual(res.status, 200);
    assert.ok(html.includes(invites.prettyCode(ann.inviteCode)));
    assert.ok(html.includes('Invitations you sent'));
    assert.ok(html.includes('Invite a recruiter'));
  });

  await t('Ann can send another invitation from the page, and needs to tick the consent box', async () => {
    session = { candidateId: String(ann._id) };
    const before = mails.length;
    const no = await postForm('/candidate/ann-lee/share', { name: 'Lee Ng', email: 'lee@acme.test' });
    assert.strictEqual(no.status, 400);
    assert.ok((await no.text()).includes('tick the box'));
    assert.strictEqual(mails.length, before);
    const yes = await postForm('/candidate/ann-lee/share', { name: 'Lee Ng', email: 'lee@acme.test', consent: 'yes' });
    assert.strictEqual(yes.status, 302);
    assert.strictEqual(yes.headers.get('location'), '/candidate/ann-lee/share?done=sent');
    assert.strictEqual(mails.length, before + 1);
  });

  await t('Ann can cancel a waiting invitation and remove Pat, who then loses the profile', async () => {
    session = { candidateId: String(ann._id) };
    const waiting = invs.find((i) => i.toEmail === 'lee@acme.test');
    const c = await postForm(`/candidate/ann-lee/share/invites/${waiting._id}/cancel`);
    assert.strictEqual(c.headers.get('location'), '/candidate/ann-lee/share?done=cancelled');
    assert.strictEqual(waiting.status, 'cancelled');
    const annConn = conns.find((x) => String(x.candidateId) === String(ann._id));
    const r = await postForm(`/candidate/ann-lee/share/people/${annConn._id}/remove`);
    assert.strictEqual(r.headers.get('location'), '/candidate/ann-lee/share?done=removed');
    assert.strictEqual(annConn.status, 'ended');
    // Pat's list no longer shows Ann and the profile is closed to him
    session = { recruiterId: String(recruiters[0]._id) };
    const home = await (await get('/viewer')).text();
    assert.ok(!home.includes('Ann Lee') && home.includes('Bob Ray'));
    assert.strictEqual((await get(`/viewer/candidate/${annConn._id}`)).status, 403);
  });

  await t('replacing her code from the page gives a new one', async () => {
    session = { candidateId: String(ann._id) };
    const old = ann.inviteCode;
    const res = await postForm('/candidate/ann-lee/share/code');
    assert.strictEqual(res.headers.get('location'), '/candidate/ann-lee/share?done=code');
    assert.notStrictEqual(ann.inviteCode, old);
  });

  server.close();
  console.log(`\n${n} passed`);
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
