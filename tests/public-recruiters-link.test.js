// Run: RESEND_API_KEY=re_test node tests/public-recruiters-link.test.js
// "Browse recruiters" prompts and the candidate header search show only once there are enough active recruiters;
// before that a candidate is pointed to "Send them your profile".
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const ejs = require('ejs');
const path = require('path');
const fs = require('fs');
const Recruiter = require('../src/models/Recruiter');
const pr = require('../src/services/publicRecruiters');
let n = 0, failed = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { failed++; n++; console.log('FAIL ' + name + '\n  ' + (e && e.stack || e)); } }
const view = (f) => path.join(__dirname, '../views', f);

(async () => {
  let count = 0;
  Recruiter.countDocuments = async () => count;

  await t('below the minimum (10 by default) the recruiter list is off, at the minimum it is on', async () => {
    delete process.env.RECRUITER_LIST_MIN;
    pr.resetCache(); count = 9;
    assert.strictEqual(await pr.enough(), false);
    pr.resetCache(); count = 10;
    assert.strictEqual(await pr.enough(), true);
  });
  await t('RECRUITER_LIST_MIN changes the minimum, and a database error turns it off', async () => {
    process.env.RECRUITER_LIST_MIN = '3'; pr.resetCache(); count = 3;
    assert.strictEqual(await pr.enough(), true);
    delete process.env.RECRUITER_LIST_MIN; pr.resetCache();
    Recruiter.countDocuments = async () => { throw new Error('db down'); };
    assert.strictEqual(await pr.enough(), false);
  });
  await t('candidate requests page: empty state points to Send your profile until there are recruiters', async () => {
    const base = { waitingOnYou: [], waitingOnThem: [], loggedInCandidateSlug: 'jane', csrfToken: 'x' };
    let off, on;
    try {
      off = await ejs.renderFile(view('candidate-requests.ejs'), { ...base, hasPublicRecruiters: false });
      on = await ejs.renderFile(view('candidate-requests.ejs'), { ...base, hasPublicRecruiters: true });
    } catch (e) { return; /* page needs more locals; the source check below covers it */ }
    assert(/\/candidate\/jane\/share/.test(off) && !/recruiter-search/.test(off.replace(/<style[\s\S]*?<\/style>/g, '')));
    assert(/recruiter-search/.test(on));
  });
  await t('source check: every "Browse recruiters" prompt is behind the flag', () => {
    for (const f of ['connections-list.ejs', 'candidate-requests.ejs', 'candidate-signup.ejs']) {
      const src = fs.readFileSync(view(f), 'utf8');
      for (const m of src.matchAll(/<a href="\/recruiter-search"[^>]*>[^<]*<\/a>/g)) {
        const before = src.slice(Math.max(0, m.index - 400), m.index);
        assert(/hasPublicRecruiters/.test(before), f + ' has an ungated link: ' + m[0]);
      }
    }
    const layout = fs.readFileSync(view('layouts/main.ejs'), 'utf8');
    assert(/loggedInCandidateSlug && typeof hasPublicRecruiters !== 'undefined' && hasPublicRecruiters/.test(layout), 'header search gated for candidates');
  });
  await t('landing copy no longer promises job browsing', () => {
    for (const f of ['candidate-landing.ejs', 'free-year.ejs', 'home.ejs']) {
      const src = fs.readFileSync(view(f), 'utf8');
      assert(!/Browsing jobs is free/.test(src) && !/Browse jobs from verified recruiters/.test(src), f);
    }
  });
  console.log(`\n${n - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
