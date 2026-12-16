// Run: RESEND_API_KEY=re_test node tests/email-deliverability.test.js
// Mail to third parties: "Name via PreCheckd" sender, Reply-To to a monitored address, and a plain-text part on every email.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const email = require('../src/services/emailService');
let n = 0, failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; n++; console.log('FAIL ' + name + '\n  ' + (e && e.stack || e)); } }

(async () => {
  const sent = [];
  // Capture what would go to Resend by replacing the client's send.
  const { Resend } = require('resend');
  const proto = Resend.prototype;
  const emailsApi = new Resend('re_test').emails;
  const origSend = Object.getPrototypeOf(emailsApi).send;
  Object.getPrototypeOf(emailsApi).send = async function (p) { sent.push(p); return { data: { id: 'x' } }; };

  await t('viaSender builds "Name via PreCheckd" on our address and strips header-breaking characters', () => {
    assert.strictEqual(email.viaSender('Jane Doe'), 'Jane Doe via PreCheckd <noreply@precheckd.com>');
    const evil = email.viaSender('Jane" <evil@x.com>\r\nBcc: a@b.com');
    assert(/^[^<>"\r\n]* via PreCheckd <noreply@precheckd\.com>$/.test(evil), evil);
    assert.strictEqual(email.viaSender(''), 'PreCheckd <noreply@precheckd.com>');
  });

  await t('htmlToText keeps link addresses, drops tags and styles', () => {
    const txt = email.htmlToText('<style>p{}</style><p>Hello &amp; welcome</p><p><a href="https://x.com/a?b=1">Write a reference</a></p>');
    assert(/Hello & welcome/.test(txt) && /Write a reference \(https:\/\/x\.com\/a\?b=1\)/.test(txt) && !/</.test(txt));
  });

  await t('niceName fixes ALL CAPS and all lower case names and leaves typed names alone', () => {
    assert.strictEqual(email.niceName('KENT MAYER'), 'Kent Mayer');
    assert.strictEqual(email.niceName('mary-jane o\'neil'), 'Mary-Jane O\'Neil');
    assert.strictEqual(email.niceName('RONALD MCDONALD'), 'Ronald Mcdonald'.replace('Mcdonald', 'McDonald'));
    assert.strictEqual(email.niceName('McDonald'), 'McDonald');
    assert.strictEqual(email.niceName('Jane van der Berg'), 'Jane van der Berg');
    assert.strictEqual(email.niceName('LUDWIG VAN BEETHOVEN'), 'Ludwig van Beethoven');
    assert.strictEqual(email.niceName(''), '');
  });

  await t('reference request: via-sender, Reply-To kent@precheckd.com, text part with the link', async () => {
    sent.length = 0;
    await email.sendReferenceRequestEmail({ to: 'ref@acme.com', toName: 'Sam', candidateName: 'JANE DOE', message: 'thanks', url: 'https://precheckd.com/ref/abc', stopUrl: 'https://precheckd.com/stop/abc' });
    const m = sent[0];
    assert(m, 'sent');
    assert.strictEqual(m.from, 'Jane Doe via PreCheckd <noreply@precheckd.com>');
    assert.strictEqual(m.subject, 'Jane Doe asked you for a reference');
    assert.strictEqual(m.replyTo, 'kent@precheckd.com');
    assert(m.text && /https:\/\/precheckd\.com\/ref\/abc/.test(m.text) && /https:\/\/precheckd\.com\/stop\/abc/.test(m.text));
  });

  await t('profile invite: same, and the candidate address is never in the headers', async () => {
    sent.length = 0;
    await email.sendProfileInviteEmail({ to: 'rec@firm.com', toName: 'Pat', candidateName: 'Jane Doe', message: '', url: 'https://precheckd.com/viewer/i/t', stopUrl: 'https://precheckd.com/viewer/i/t/stop', code: 'ABCD-2345' });
    const m = sent[0];
    assert.strictEqual(m.from, 'Jane Doe via PreCheckd <noreply@precheckd.com>');
    assert.strictEqual(m.replyTo, 'kent@precheckd.com');
    assert(/ABCD-2345/.test(m.text));
  });

  await t('every other email also gets a text part', async () => {
    sent.length = 0;
    await email.sendStaffAlertEmail({ subject: 's', headline: 'Head', paragraphs: ['one'], buttonUrl: 'https://x.com', buttonLabel: 'Open' }).catch(() => {});
    process.env.STAFF_ALERT_EMAIL = 'a@b.com';
    await email.sendStaffAlertEmail({ subject: 's', headline: 'Head', paragraphs: ['one'], buttonUrl: 'https://x.com', buttonLabel: 'Open' });
    assert(sent[0] && /Head/.test(sent[0].text) && /https:\/\/x\.com/.test(sent[0].text));
  });

  Object.getPrototypeOf(emailsApi).send = origSend;
  console.log(`\n${n - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
