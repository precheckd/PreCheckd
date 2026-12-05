// Run: RESEND_API_KEY=re_test node tests/phone-skip.test.js
// The text-code step: "Resend code" works from the profile (not only right after signup), is rate limited, and "Skip for now" says where to go next.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.MOCK_SMS = 'true';
const assert = require('assert');
const Recruiter = require('../src/models/Recruiter');
const Candidate = require('../src/models/Candidate');
const membership = require('../src/services/membership');
const recruiterRouter = require('../src/routes/founding-recruiter');
const candidateRouter = require('../src/routes/candidate');

let n = 0; let failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } }
const handler = (router, path) => router.stack.find((l) => l.route && l.route.path === path && l.route.methods.post).route.stack[0].handle;
async function call(h, session) {
  const out = {}; const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  await h({ session, body: {} }, res); return out;
}
const origLog = console.log;

(async () => {
  const q = (doc) => ({ select: async () => doc });
  await t('a recruiter who skipped signup can get a new code from their profile, using the number on the account', async () => {
    Recruiter.findById = () => q({ phone: '+15555550100', isPhoneVerified: false });
    const session = { recruiterId: 'r1' };
    console.log = () => {};
    const r = await call(handler(recruiterRouter, '/resend-code'), session); console.log = origLog;
    assert.strictEqual(r.body.success, true); assert(session.phoneVerificationCode && session.phoneVerificationExpires);
  });
  await t('asking again right away is refused', async () => {
    Recruiter.findById = () => q({ phone: '+15555550100', isPhoneVerified: false });
    const session = { recruiterId: 'r1', lastCodeSentAt: Date.now() - 5000 };
    const r = await call(handler(recruiterRouter, '/resend-code'), session);
    assert.strictEqual(r.status, 429);
  });
  await t('no phone anywhere, nothing is sent', async () => {
    const r = await call(handler(recruiterRouter, '/resend-code'), {});
    assert.strictEqual(r.status, 400);
  });
  await t('an already verified phone gets no new code from the profile route', async () => {
    Recruiter.findById = () => q({ phone: '+15555550100', isPhoneVerified: true });
    const r = await call(handler(recruiterRouter, '/resend-code'), { recruiterId: 'r1' });
    assert.strictEqual(r.status, 400);
  });
  await t('candidates get the same: new code from the account number', async () => {
    Candidate.findById = () => q({ phone: '+15555550101', isPhoneVerified: false });
    const session = { candidateId: 'c1' };
    console.log = () => {};
    const r = await call(handler(candidateRouter, '/resend-code'), session); console.log = origLog;
    assert.strictEqual(r.body.success, true); assert(session.candidatePhoneVerificationCode);
  });
  await t('skip says payment comes next for a recruiter without a plan, and the ID step for one with', async () => {
    Recruiter.findById = async () => ({ _id: 'r1' });
    const real = membership.isMember;
    membership.isMember = () => false;
    assert.strictEqual((await call(handler(recruiterRouter, '/skip-phone'), { recruiterId: 'r1' })).body.paymentRequired, true);
    membership.isMember = () => true;
    assert.strictEqual((await call(handler(recruiterRouter, '/skip-phone'), { recruiterId: 'r1' })).body.paymentRequired, false);
    membership.isMember = real;
  });
  await t('skip needs a signed-in signup', async () => {
    assert.strictEqual((await call(handler(recruiterRouter, '/skip-phone'), {})).status, 400);
  });
  console.log(`\n${n} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
})();
