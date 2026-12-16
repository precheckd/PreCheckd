// Run: RESEND_API_KEY=re_test node tests/request-invite-page.test.js
// The request-an-invite page must state the free-year offer and its conditions up front.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const ejs = require('ejs');
const path = require('path');

(async () => {
  const file = path.join(__dirname, '..', 'views', 'request-invite.ejs');
  const html = await ejs.renderFile(file, { done: false, error: null, form: {}, pageTitle: 'Request an invite' });
  assert.ok(html.includes('Founding members get their first month free, then a full free year when they post 3 jobs.'));
  assert.ok(html.includes("If you don't post 3 jobs in the first month, you'd be charged the $349 founding price"));
  assert.ok(html.includes('$349 founding price') && html.includes('renews at $349 a year unless you cancel'));
  assert.ok(html.includes('Request my invite'));
  const done = await ejs.renderFile(file, { done: true, error: null, form: {}, pageTitle: 'Request an invite' });
  assert.ok(!done.includes('Founding members get their first month free, then a full free year when they post 3 jobs.'), 'the offer is not repeated on the thank-you view');
  console.log('2 checks passed');
})().catch((e) => { console.log('FAIL ' + e.message); process.exit(1); });
