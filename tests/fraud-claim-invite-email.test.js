// Run: RESEND_API_KEY=re_test node tests/fraud-claim-invite-email.test.js
// The first email to a reported address: neutral, says the report is unreviewed, pitches verification second,
// and never reveals the reporter or what they said.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.APP_BASE_URL = 'https://precheckd.test';
process.env.MOCK_EMAIL = 'true';
const assert = require('assert');
const lines = [];
const origLog = console.log;
console.log = (...a) => { lines.push(a.join(' ')); };
const { sendFraudClaimInviteEmail } = require('../src/services/emailService');

(async () => {
  await sendFraudClaimInviteEmail('pat@acme.com', 'tok123');
  console.log = origLog;
  const out = lines.join('\n');
  assert.ok(out.includes('To: pat@acme.com') && out.includes('A report was filed about this email address on PreCheckd'));
  assert.ok(out.includes('https://precheckd.test/reset-password/tok123'));
  assert.ok(out.includes("We haven't reviewed or confirmed the report"));
  assert.ok(out.includes('get verified') && out.includes('verified badge'));
  assert.ok(out.includes('If you got this by mistake, you can ignore it.'));
  assert.ok(!out.includes('only contact you again'), 'the "only contact you again" line was dropped on purpose');
  console.log('checks passed');
})().catch((e) => { console.log = origLog; console.log('FAIL ' + e.message); process.exit(1); });
