// Run: node tests/tracker-linkedin.test.js
// The "Find recruiters at this company" button on a tracker entry: a plain LinkedIn people-search link, opened by the
// candidate in their own LinkedIn. It is built safely from the company name and hidden when there is no real company.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const ejs = require('ejs');
const fs = require('fs');
const path = require('path');
const { recruiterSearchUrl } = require('../src/utils/linkedin');

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

(async () => {
  await t('the link is a LinkedIn people search for "recruiter <company>"', async () => {
    const u = new URL(recruiterSearchUrl('Acme Corp'));
    assert.strictEqual(u.hostname, 'www.linkedin.com');
    assert.strictEqual(u.pathname, '/search/results/people/');
    assert.strictEqual(u.searchParams.get('keywords'), 'recruiter Acme Corp');
  });

  await t('odd company names are encoded, trimmed and cannot break out of the link', async () => {
    const u = new URL(recruiterSearchUrl('  AT&T "Labs" <b>x</b> & Sons  '));
    assert.strictEqual(u.hostname, 'www.linkedin.com');
    const kw = u.searchParams.get('keywords');
    assert.ok(kw.startsWith('recruiter AT&T') && !kw.includes('"') && !kw.includes('<'));
    assert.strictEqual(new URL(recruiterSearchUrl('x'.repeat(500))).searchParams.get('keywords').length, 'recruiter '.length + 80);
  });

  await t('no link when there is no real company', async () => {
    assert.strictEqual(recruiterSearchUrl(''), null);
    assert.strictEqual(recruiterSearchUrl(null), null);
    assert.strictEqual(recruiterSearchUrl('Not provided'), null);
  });

  await t('the entry page shows the button, opens a new tab safely, and hides it without a link', async () => {
    const base = { pageTitle: 'x', app: { _id: 'a1', company: 'Acme Corp', roleTitle: 'Engineer', status: 'applied', history: [] }, STATUSES: ['applied'], STATUS_LABELS: { applied: 'Applied' }, history: [], mails: [], error: null, saved: false, posting: null };
    const file = path.join(__dirname, '../views/tracker-entry.ejs');
    const h = await ejs.renderFile(file, { ...base, recruiterSearch: recruiterSearchUrl('Acme Corp') });
    assert.ok(h.includes('Find recruiters at Acme Corp on LinkedIn') && h.includes('target="_blank"') && h.includes('rel="noopener noreferrer"'));
    assert.ok(h.includes('linkedin.com/search/results/people'));
    const none = await ejs.renderFile(file, { ...base, recruiterSearch: null });
    assert.ok(!none.includes('Find recruiters at'));
  });

  await t('the route passes the link to the page', async () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/routes/tracker.js'), 'utf8');
    assert.ok(src.includes("recruiterSearchUrl(app.company)"));
  });

  console.log(`\n${n} passed`);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
