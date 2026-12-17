// Run: RESEND_API_KEY=re_test node tests/public-jobs-link.test.js
// The Jobs button and "Browse jobs" links show only when at least one job is open to visitors.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const ejs = require('ejs');
const path = require('path');
const JobPosting = require('../src/models/JobPosting');
const membership = require('../src/services/membership');
const pub = require('../src/services/publicJob');
const publicJobs = require('../src/services/publicJobs');
let n = 0, failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; n++; console.log('FAIL ' + name + '\n  ' + (e && e.stack || e)); } }

(async () => {
  let rows = [];
  JobPosting.find = async () => rows;
  pub.isOpenNow = () => true;
  membership.visiblePostings = async (x) => x;

  await t('no open jobs: hasAny is false', async () => {
    publicJobs.resetCache(); rows = [];
    assert.strictEqual(await publicJobs.hasAny(), false);
  });
  await t('an open job turns it on, after the one-minute cache', async () => {
    rows = [{ _id: 'j1' }];
    assert.strictEqual(await publicJobs.hasAny({ now: Date.now() + 1000 }), false, 'cached');
    assert.strictEqual(await publicJobs.hasAny({ now: Date.now() + 61 * 1000 }), true);
  });
  await t('postings hidden by membership rules do not count', async () => {
    publicJobs.resetCache(); rows = [{ _id: 'j1' }];
    membership.visiblePostings = async () => [];
    assert.strictEqual(await publicJobs.hasAny(), false);
  });
  await t('a database error hides the link instead of breaking pages', async () => {
    publicJobs.resetCache();
    JobPosting.find = async () => { throw new Error('db down'); };
    assert.strictEqual(await publicJobs.hasAny(), false);
  });
  await t('landing page: "Browse jobs" shows only when jobs are open', async () => {
    const file = path.join(__dirname, '../views/candidate-landing.ejs');
    const base = { pageTitle: 't', metaDescription: 'd', loggedInCandidateSlug: null, loggedInRecruiterSlug: null, csrfToken: 'x' };
    const off = await ejs.renderFile(file, { ...base, hasPublicJobs: false });
    const on = await ejs.renderFile(file, { ...base, hasPublicJobs: true });
    const btn = /<a href="\/jobs" class="btn btn-secondary btn-large">Browse jobs<\/a>/g;
    assert.strictEqual((off.match(btn) || []).length, 0);
    assert.strictEqual((on.match(btn) || []).length, 1); // the final call-to-action; the top of the page is the title and the toolkit box
  });
  console.log(`\n${n - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
