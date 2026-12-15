// Run: RESEND_API_KEY=re_test node tests/viewer-tier.test.js
// "Send your profile to a recruiter" and the free viewer tier: the invite rules, the code, who gets access, the wall around a
// viewer account, and the pages.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.MOCK_EMAIL = 'true';
process.env.APP_BASE_URL = 'https://example.test';
delete process.env.BILLING_ENABLED;
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const mongoose = require('mongoose');
const Candidate = require('../src/models/Candidate');
const Recruiter = require('../src/models/Recruiter');
const ConnectionRequest = require('../src/models/ConnectionRequest');
const ProfileInvite = require('../src/models/ProfileInvite');
const Notification = require('../src/models/Notification');
const emailService = require('../src/services/emailService');
const invites = require('../src/services/profileInvites');
const viewerTier = require('../src/services/viewerTier');
const { gate, BLOCKED, ROUTE_FILES } = require('../src/middleware/viewerGate');

let n = 0, failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } }
const oid = () => new mongoose.Types.ObjectId();

// ---- in-memory stand-ins ----
const matches = (r, f) => Object.entries(f).every(([k, v]) => {
  if (k === '$or') return v.some((alt) => matches(r, alt));
  if (v && typeof v === 'object' && !(v instanceof mongoose.Types.ObjectId) && !(v instanceof Date)) {
    if (v.$in) return v.$in.includes(r[k]);
    if (v.$nin) return !v.$nin.includes(r[k]);
    if (v.$ne !== undefined) return String(r[k]) !== String(v.$ne);
    if (v.$gte) return new Date(r[k]) >= new Date(v.$gte);
  }
  return String(r[k]) === String(v);
});
const chain = (arr) => { const p = Promise.resolve(arr); p.sort = () => p; p.limit = () => p; p.populate = () => p; p.select = () => p; return p; };
const wrap = (r) => { r.save = async () => {}; return r; };

let invs = [], conns = [], recruiters = [], candidates = [];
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
ConnectionRequest.find = (f) => chain(conns.filter((r) => matches(r, f)).sort((a, b) => b.createdAt - a.createdAt));
ConnectionRequest.findById = async (id) => conns.find((r) => String(r._id) === String(id)) || null;
Recruiter.findOne = (f) => { const r = recruiters.find((x) => matches(x, f)) || null; const p = Promise.resolve(r); p.select = () => p; return p; };
Candidate.exists = async (f) => (candidates.some((c) => matches(c, f)) ? { _id: 1 } : null);
Candidate.findOne = async (f) => candidates.find((c) => matches(c, f)) || null;
Candidate.findById = async (id) => candidates.find((c) => String(c._id) === String(id)) || null;
Notification.create = async () => ({});

const mails = [];
emailService.sendProfileInviteEmail = async (a) => { mails.push(a); };

const ann = wrap({ _id: oid(), firstName: 'Ann', lastName: 'Lee', email: 'ann@home.test', slug: 'ann-lee', isPhoneVerified: true, isIdentityVerified: true, billing: {}, inviteCode: null });
candidates.push(ann);
const invite = (over = {}) => invites.create(ann, { name: 'Pat Boss', email: 'pat@acme.test', message: 'Hope you are well', consent: 'yes', ...over });
const tokenOf = (mail) => mail.url.split('/viewer/i/')[1];
const rec = (over = {}) => wrap({ _id: oid(), firstName: 'Pat', lastName: 'Boss', email: 'pat@acme.test', phone: '+15555550123', isPhoneVerified: true, isSuspended: false, accountTier: 'viewer', billing: {}, ...over });

(async () => {
  // ---- the code ----
  await t('codes are 8 characters from an alphabet without look-alikes, and typing is forgiving', async () => {
    for (let i = 0; i < 200; i++) assert.match(invites.makeCode(), /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
    assert.strictEqual(invites.normalizeCode(' abcd-2345 '), 'ABCD2345');
    assert.strictEqual(invites.prettyCode('ABCD2345'), 'ABCD-2345');
    assert.strictEqual(invites.prettyCode(null), '');
  });

  // ---- sending ----
  await t('an invitation needs consent, a name, a full company email, and no contact details in the note', async () => {
    assert.match((await invite({ consent: '' })).error, /tick the box/i);
    assert.match((await invite({ name: '' })).error, /name/i);
    assert.match((await invite({ email: 'nope' })).error, /email address/i);
    assert.match((await invite({ email: 'ANN@home.test' })).error, /own email/i);
    assert.match((await invite({ email: 'pat@gmail.com' })).error, /company email/i);
    assert.match((await invite({ message: 'call me 555-123-4567' })).error, /phone numbers/i);
    assert.match((await invite({ message: 'see https://evil.test' })).error, /links/i);
    assert.strictEqual(mails.length, 0);
    assert.strictEqual(invs.length, 0);
  });

  await t('only a candidate with verified phone and identity can share', async () => {
    const half = wrap({ ...ann, isIdentityVerified: false });
    assert.match((await invites.create(half, { name: 'P', email: 'pat@acme.test', consent: 'yes' })).error, /verifying/i);
    assert.strictEqual(invs.length, 0);
  });

  let first;
  await t('a good invitation emails a link, includes the code, and stores only the hash of the token', async () => {
    const r = await invite();
    assert.ok(r.invite && !r.error, r.error);
    assert.strictEqual(mails.length, 1);
    assert.strictEqual(mails[0].to, 'pat@acme.test');
    assert.strictEqual(mails[0].candidateName, 'Ann Lee');
    assert.match(mails[0].code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.strictEqual(mails[0].existingAccount, false);
    assert.strictEqual(mails[0].stopUrl, mails[0].url + '/stop');
    const token = tokenOf(mails[0]);
    assert.ok(token.length >= 30);
    assert.notStrictEqual(r.invite.tokenHash, token);
    assert.strictEqual(r.invite.tokenHash.length, 64);
    assert.ok(ann.inviteCode && ann.inviteCode.length === 8);
    first = { token, code: ann.inviteCode };
  });

  await t('the same person cannot be invited twice while the first is open', async () => {
    assert.match((await invite()).error, /already invited/i);
    assert.strictEqual(mails.length, 1);
  });

  await t('there is a daily cap on invitations', async () => {
    for (let i = 0; i < 4; i++) assert.ok((await invite({ email: `p${i}@acme.test` })).invite);
    assert.match((await invite({ email: 'extra@acme.test' })).error, /up to 5 invitations a day/i);
    assert.strictEqual(invs.length, 5);
  });

  await t('someone who asked us to stop is never emailed again, and the answer does not say why', async () => {
    const before = mails.length;
    const inv = await invites.stop(first.token);
    assert.ok(inv);
    assert.ok(invs.filter((r) => r.toEmail === 'pat@acme.test').every((r) => r.optOutAll && r.status === 'stopped'));
    invs = invs.filter((r) => r.toEmail === 'pat@acme.test'); // new day, fresh cap
    const r = await invite();
    assert.match(r.error, /cannot send an invitation to that address/i);
    assert.strictEqual(mails.length, before);
    assert.strictEqual((await invites.lookup(first.token)).state, 'stopped');
  });

  await t('links: unknown, open, joined and cancelled states', async () => {
    invs = [];
    const r = await invite({ email: 'lee@acme.test', name: 'Lee' });
    const token = tokenOf(mails[mails.length - 1]);
    assert.strictEqual((await invites.lookup('nope')).state, 'invalid');
    assert.strictEqual((await invites.lookup(token)).state, 'open');
    await invites.cancel(ann, r.invite._id);
    assert.strictEqual((await invites.lookup(token)).state, 'closed');
  });

  await t('an address that already has a recruiter account gets the log-in version of the email', async () => {
    invs = [];
    recruiters = [rec({ email: 'old@acme.test', accountTier: 'standard' })];
    await invite({ email: 'old@acme.test', name: 'Old' });
    assert.strictEqual(mails[mails.length - 1].existingAccount, true);
  });

  await t('a suspended recruiter, a candidate address, and someone who already has access cannot be invited', async () => {
    invs = []; conns = [];
    const bad = rec({ email: 'bad@acme.test', isSuspended: true });
    const done = rec({ email: 'done@acme.test' });
    recruiters = [bad, done];
    candidates.push({ _id: oid(), email: 'cand@acme.test' });
    assert.match((await invite({ email: 'bad@acme.test' })).error, /cannot send/i);
    assert.match((await invite({ email: 'cand@acme.test' })).error, /cannot send/i);
    conns.push(wrap({ _id: oid(), candidateId: ann._id, recruiterId: done._id, status: 'accepted', createdAt: new Date() }));
    assert.match((await invite({ email: 'done@acme.test' })).error, /already see your profile/i);
    candidates = candidates.filter((c) => c.email !== 'cand@acme.test');
  });

  // ---- access ----
  await t('joining with the link gives the recruiter an accepted, invited connection and tells the candidate', async () => {
    invs = []; conns = []; recruiters = [];
    const r = await invite({ email: 'new@acme.test', name: 'New' });
    const token = tokenOf(mails[mails.length - 1]);
    const pat = rec({ email: 'new@acme.test' });
    recruiters.push(pat);
    const out = await invites.joinWithToken(pat, token);
    assert.ok(out.connection && !out.error, out.error);
    assert.strictEqual(out.connection.status, 'accepted');
    assert.strictEqual(out.connection.viaInvite, true);
    assert.strictEqual(String(out.connection.candidateId), String(ann._id));
    assert.strictEqual(r.invite.status, 'joined');
    assert.strictEqual(String(r.invite.recruiterId), String(pat._id));
    // opening it again is harmless
    const again = await invites.joinWithToken(pat, token);
    assert.strictEqual(again.already, true);
    assert.strictEqual(conns.length, 1);
  });

  await t('the link only works for the email address it was sent to, and only after the phone is verified', async () => {
    invs = []; conns = [];
    await invite({ email: 'only@acme.test', name: 'Only' });
    const token = tokenOf(mails[mails.length - 1]);
    assert.match((await invites.joinWithToken(rec({ email: 'someone@else.test' }), token)).error, /email address the invitation was sent to/i);
    assert.match((await invites.joinWithToken(rec({ email: 'only@acme.test', isPhoneVerified: false }), token)).error, /verify your phone/i);
    assert.match((await invites.joinWithToken(rec({ email: 'only@acme.test', isSuspended: true }), token)).error, /cannot add/i);
    assert.strictEqual(conns.length, 0);
  });

  await t('a candidate who is not sharing right now cannot be added', async () => {
    const lapsed = wrap({ ...ann, isIdentityVerified: false, inviteCode: 'QQQQ2222' });
    const out = await invites.connect(rec(), lapsed);
    assert.match(out.error, /not sharing/i);
  });

  await t('a code adds the candidate, accepts a pending request, and is forgiving about typing', async () => {
    conns = []; recruiters = [];
    ann.inviteCode = 'ABCD2345';
    const pat = rec(); recruiters.push(pat);
    const out = await invites.addByCode(pat, 'abcd-2345');
    assert.ok(out.connection && !out.error, out.error);
    assert.strictEqual(out.connection.viaInvite, true);
    assert.strictEqual((await invites.addByCode(pat, 'ABCD 2345')).already, true);
    // a request the candidate sent earlier is simply accepted
    conns = [wrap({ _id: oid(), candidateId: ann._id, recruiterId: pat._id, status: 'pending', createdAt: new Date() })];
    const acc = await invites.addByCode(pat, 'ABCD2345');
    assert.strictEqual(acc.connection.status, 'accepted');
    assert.strictEqual(conns.length, 1);
  });

  await t('a wrong, short or unknown code is refused', async () => {
    const pat = rec({ _id: oid() });
    assert.match((await invites.addByCode(pat, 'abc')).error, /does not look right/i);
    assert.match((await invites.addByCode(pat, 'ZZZZ9999')).error, /could not find/i);
  });

  await t('guessing codes is limited', async () => {
    const guesser = rec({ _id: oid() });
    let last;
    for (let i = 0; i < 12; i++) last = await invites.addByCode(guesser, 'ZZZZ9999');
    assert.match(last.error, /too many tries/i);
  });

  await t('a typed code cannot bring back an ended connection, but a personal link can', async () => {
    conns = []; invs = [];
    const pat = rec(); recruiters = [pat];
    ann.inviteCode = 'ABCD2345';
    conns.push(wrap({ _id: oid(), candidateId: ann._id, recruiterId: pat._id, status: 'ended', endedBy: 'candidate', createdAt: new Date() }));
    const typed = await invites.addByCode(pat, 'ABCD2345');
    assert.match(typed.error, /was ended/i);
    await invite({ email: 'pat@acme.test', name: 'Pat' });
    const viaLink = await invites.joinWithToken(pat, tokenOf(mails[mails.length - 1]));
    assert.strictEqual(viaLink.connection.status, 'accepted');
    assert.strictEqual(viaLink.connection.endedBy, null);
  });

  await t('replacing the code stops the old one working but keeps people already added', async () => {
    conns = []; recruiters = [];
    ann.inviteCode = 'ABCD2345';
    const pat = rec({ _id: oid() }); recruiters.push(pat);
    await invites.addByCode(pat, 'ABCD2345');
    const newCode = await invites.regenerateCode(ann);
    assert.notStrictEqual(newCode, 'ABCD2345');
    const other = rec({ _id: oid() });
    assert.match((await invites.addByCode(other, 'ABCD2345')).error, /could not find/i);
    assert.strictEqual(conns.filter((c) => c.status === 'accepted').length, 1);
  });

  await t('the candidate can remove someone, but only people added through an invitation', async () => {
    conns = [];
    const pat = rec({ _id: oid() });
    const inv = wrap({ _id: oid(), candidateId: ann._id, recruiterId: pat._id, status: 'accepted', viaInvite: true, createdAt: new Date() });
    const normal = wrap({ _id: oid(), candidateId: ann._id, recruiterId: oid(), status: 'accepted', viaInvite: false, createdAt: new Date() });
    const strangers = wrap({ _id: oid(), candidateId: oid(), recruiterId: oid(), status: 'accepted', viaInvite: true, createdAt: new Date() });
    conns.push(inv, normal, strangers);
    assert.match((await invites.removeAccess(ann, normal._id)).error, /not found/i);
    assert.match((await invites.removeAccess(ann, strangers._id)).error, /not found/i);
    const out = await invites.removeAccess(ann, inv._id);
    assert.strictEqual(out.connection.status, 'ended');
    assert.strictEqual(out.connection.endedBy, 'candidate');
    assert.match((await invites.removeAccess(ann, inv._id)).error, /no longer has access/i);
  });

  // ---- the viewer account ----
  await t('a viewer is limited until they pay; paying (with billing on) lifts it and makes them a normal account', async () => {
    const v = rec();
    assert.strictEqual(viewerTier.isLimited(v), true);
    assert.strictEqual(viewerTier.isLimited(rec({ accountTier: 'standard' })), false);
    process.env.BILLING_ENABLED = 'true';
    assert.strictEqual(viewerTier.isLimited(v), true);
    const paid = rec({ billing: { status: 'active' } });
    assert.strictEqual(viewerTier.isLimited(paid), false);
    const saved = [];
    Recruiter.updateOne = async (f, u) => { saved.push(u.$set.accountTier); };
    assert.strictEqual(await viewerTier.upgradeIfPaid(paid), true);
    assert.strictEqual(paid.accountTier, 'standard');
    assert.deepStrictEqual(saved, ['standard']);
    assert.strictEqual(await viewerTier.upgradeIfPaid(v), false);
    delete process.env.BILLING_ENABLED;
    // billing switched off never lifts the limits
    assert.strictEqual(viewerTier.isLimited(rec({ billing: { status: 'active' } })), true);
  });

  // ---- the wall ----
  const run = (path, { viewer = true, method = 'GET', accept = '' } = {}) => {
    const out = { redirected: null, status: null, body: null, nextCalled: false };
    const req = { viewerLimited: viewer, path: path.split('?')[0], originalUrl: path, method, get: (h) => (h.toLowerCase() === 'accept' ? accept : '') };
    const res = { redirect: (u) => { out.redirected = u; }, status: (s) => { out.status = s; return res; }, json: (b) => { out.body = b; }, send: (b) => { out.body = b; } };
    gate(req, res, () => { out.nextCalled = true; });
    return out;
  };
  const id24 = 'a'.repeat(24);

  await t('a viewer is sent to the upgrade page from every recruiter-only area', async () => {
    for (const p of ['/candidate-search', '/candidate-search?q=java', '/recruiter-jobs', '/recruiter-jobs/new', '/mail', '/outreach/x', '/signature', '/recruiter/pat-boss/edit',
      '/recruiter-dashboard/reports', '/recruiter-dashboard/requests', `/recruiter-dashboard/requests/${id24}/resume`, '/tracker']) {
      const out = run(p);
      assert.strictEqual(out.redirected, '/viewer/upgrade', p);
      assert.strictEqual(out.nextCalled, false, p);
    }
  });

  await t('blocked actions and API calls are refused, not redirected', async () => {
    assert.strictEqual(run(`/recruiter-dashboard/requests/${id24}/request-full-access`, { method: 'POST' }).status, 403);
    assert.strictEqual(run(`/recruiter-dashboard/requests/${id24}/test`, { method: 'POST' }).status, 403);
    assert.strictEqual(run('/recruiter-jobs', { method: 'POST' }).status, 403);
    const api = run('/api/saved-recruiters', { accept: 'application/json' });
    assert.strictEqual(api.status, 403);
    assert.strictEqual(api.body.upgrade, '/viewer/upgrade');
  });

  await t('the normal profile link is swapped for the limited copy, keeping the tab', async () => {
    assert.strictEqual(run(`/recruiter-dashboard/requests/${id24}/candidate`).redirected, `/viewer/candidate/${id24}`);
    assert.strictEqual(run(`/recruiter-dashboard/requests/${id24}/candidate?tab=messages`).redirected, `/viewer/candidate/${id24}?tab=messages`);
  });

  await t('what a viewer is for stays open', async () => {
    for (const p of ['/viewer', '/viewer/upgrade', `/viewer/candidate/${id24}`, '/connections', '/messages', `/messages/thread/${id24}`, '/billing', '/notifications',
      '/logout', '/login', '/', '/terms', '/jobs', '/founding-recruiter', '/api/founding-recruiter/verify-phone', '/account/delete', '/check']) {
      const out = run(p);
      assert.strictEqual(out.nextCalled, true, p);
      assert.strictEqual(out.redirected, null, p);
    }
  });

  await t('someone who is not a limited viewer is never touched by the wall', async () => {
    for (const p of ['/candidate-search', '/recruiter-jobs', `/recruiter-dashboard/requests/${id24}/candidate`]) assert.strictEqual(run(p, { viewer: false }).nextCalled, true, p);
  });

  await t('every route file that reads the recruiter session is classified, and "shut" files are really in the blocked list', async () => {
    const dir = path.join(__dirname, '..', 'src', 'routes');
    const found = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).filter((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes('session.recruiterId')).map((f) => `src/routes/${f}`);
    const unclassified = found.filter((f) => !ROUTE_FILES[f]);
    assert.deepStrictEqual(unclassified, [], 'Classify these in middleware/viewerGate.js ROUTE_FILES: ' + unclassified.join(', '));
    const shut = { 'src/routes/candidate-search.js': '/candidate-search', 'src/routes/recruiter-jobs.js': '/recruiter-jobs', 'src/routes/mail.js': '/mail', 'src/routes/recruiter-profile.js': '/recruiter/x',
      'src/routes/signature.js': '/signature', 'src/routes/recruiter-dashboard.js': '/recruiter-dashboard/reports', 'src/routes/tracker.js': '/tracker' };
    for (const [file, sample] of Object.entries(shut)) {
      assert.strictEqual(ROUTE_FILES[file], 'shut', file);
      assert.ok(BLOCKED.some((re) => re.test(sample)), `${file} (${sample}) is not covered by BLOCKED`);
    }
    assert.ok(BLOCKED.some((re) => re.test('/outreach/x')));
  });

  // ---- the pages ----
  const render = (view, data) => ejs.renderFile(path.join(__dirname, '..', 'views', view + '.ejs'), data);
  const inv = { toEmail: 'pat@acme.test', toName: 'Pat', message: 'Hope you are well', candidateId: ann._id };

  await t('the invitation page: join form, log-in version, and the closed states', async () => {
    const join = await render('viewer-join', { state: 'join', invite: inv, candidateName: 'Ann Lee', token: 'tok', error: '', form: {}, code: '' });
    assert.match(join, /Ann Lee invited you to see their verified profile/);
    assert.match(join, /value="pat@acme\.test" readonly/);
    assert.match(join, /Hope you are well/);
    assert.match(join, /Stop these invitations/);
    const login = await render('viewer-join', { state: 'login', invite: inv, candidateName: 'Ann Lee', token: 'tok', error: '', form: {}, code: 'ABCD-2345' });
    assert.match(login, /already have a PreCheckd recruiter account/);
    assert.match(login, /ABCD-2345/);
    for (const [state, text] of [['invalid', /Link not found/], ['closed', /invitation is closed/], ['stopped', /No more invitations/], ['stop_ask', /Stop these invitations\?/], ['stopped_done', /Done\. No more emails/]]) {
      assert.match(await render('viewer-join', { state, invite: inv, candidateName: 'Ann Lee', token: 'tok', error: '', form: {}, code: '' }), text, state);
    }
  });

  await t('the viewer home: list with unread badge, unverified-ID pill, code box, upgrade card; phone step when unverified', async () => {
    const people = [{ id: id24, name: 'Ann Lee', photoUrl: null, initials: 'AL', verification: { phoneVerified: true, identityVerified: true }, titles: ['Support Engineer'], unavailable: false, unread: 2, sinceInvite: true }];
    const html = await render('viewer-home', { recruiter: rec(), limited: true, people, phoneVerified: true, phoneTail: '0123', notice: 'Added.', error: '' });
    assert.match(html, /Ann Lee/);
    assert.match(html, /2 new/);
    assert.match(html, /\/viewer\/candidate\/aaaaaaaaaaaaaaaaaaaaaaaa\?tab=messages/);
    assert.match(html, /action="\/viewer\/add"/);
    assert.match(html, /See what upgrading unlocks/);
    const paid = await render('viewer-home', { recruiter: rec(), limited: false, people: [], phoneVerified: true, phoneTail: '0123', notice: '', error: '' });
    assert.doesNotMatch(paid, /See what upgrading unlocks/);
    assert.match(paid, /No candidates yet/);
    const phone = await render('viewer-home', { recruiter: rec(), limited: true, people: [], phoneVerified: false, phoneTail: '0123', notice: '', error: '' });
    assert.match(phone, /Confirm your phone number/);
    assert.match(phone, /ending 0123/);
    assert.doesNotMatch(phone, /Add a candidate with their code/);
  });

  await t('the upgrade page explains free vs paid and points at billing', async () => {
    const html = await render('viewer-upgrade', { recruiter: rec(), limited: true, from: 'tests' });
    assert.match(html, /Ask candidates for their video, interview answers and resume/);
    assert.match(html, /href="\/billing"/);
    assert.doesNotMatch(html, /already a full account/);
    assert.match(await render('viewer-upgrade', { recruiter: rec(), limited: false, from: '' }), /already a full account/);
  });

  await t('the candidate share page: invite form with consent text, code, who has access, invitations sent', async () => {
    const people = [{ _id: oid(), respondedAt: new Date(), recruiterId: { firstName: 'Pat', lastName: 'Boss', company: 'Acme', accountTier: 'viewer', isIdentityVerified: false } }];
    const sentList = [{ _id: oid(), toName: 'Lee', toEmail: 'lee@acme.test', status: 'sent', sentAt: new Date(), createdAt: new Date() }];
    const html = await render('candidate-share', { candidate: ann, blocked: null, limits: invites.LIMITS, code: 'ABCD-2345', invites: sentList, people, error: null, notice: '', form: {} });
    assert.match(html, /Send your profile to a recruiter/);
    assert.match(html, /They will not see my video, interview answers, resume or contact details unless I approve it/);
    assert.match(html, /ABCD-2345/);
    assert.match(html, /Free account, ID not verified/);
    assert.match(html, /\/share\/people\/[a-f0-9]{24}\/remove/);
    assert.match(html, /\/share\/invites\/[a-f0-9]{24}\/cancel/);
    const blocked = await render('candidate-share', { candidate: ann, blocked: 'Finish verifying your phone and identity first.', limits: invites.LIMITS, code: '', invites: [], people: [], error: null, notice: '', form: {} });
    assert.match(blocked, /Not available yet/);
    assert.doesNotMatch(blocked, /Invite a recruiter/);
  });

  await t('the viewer copy of the profile: no request-access form, no test requests, upgrade links instead', async () => {
    const candidate = { anonId: 'x', displayName: 'Ann Lee', photoUrl: null, bio: 'Hello', workHistory: [{ jobTitle: 'Engineer', employerName: 'Acme', startDate: '2020', endDate: null }], educationHistory: [], certifications: [], verification: { emailVerified: true, phoneVerified: true, identityVerified: true }, email: null, phone: null };
    const data = { pane: null, requestId: 'r1', fullAccessStatus: 'none', references: [], skillsView: null, candidate, video: null, resumeUrl: null, title: 't' };
    const viewer = await render('recruiter-candidate-profile', { ...data, viewerMode: true, testPanel: null });
    assert.match(viewer, /Verify and upgrade to request access/);
    assert.doesNotMatch(viewer, /request-full-access/);
    assert.doesNotMatch(viewer, /action="\/recruiter-dashboard\/requests\/r1\/test"/);
    assert.match(viewer, /\/viewer\/upgrade\?from=tests/);
    const normal = await render('recruiter-candidate-profile', { ...data, testPanel: { notice: null, hours: 48, max: 3, catalog: [], credits: { left: 1 }, sent: [] } });
    assert.match(normal, /request-full-access/);
    assert.doesNotMatch(normal, /Verify and upgrade to request access/);
  });

  await t('the candidate profile shows four buttons including the new one', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'views', 'candidate-profile.ejs'), 'utf8');
    assert.match(src, /\/share">Send your profile to a recruiter<\/a>/);
    assert.strictEqual((src.match(/class="cprofile-link-btn"/g) || []).length, 4);
  });

  console.log(`\n${n} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
