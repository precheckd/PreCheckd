// Run: RESEND_API_KEY=re_test node tests/candidate-landing-page.test.js
// The candidate page is the one candidate page: free copy with no end date and no prices, the shared toolkit box, a short FAQ,
// and the old /free-year address redirects here (query string kept, so tagged links still count on the Link Sources page).
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
process.env.BILLING_ENABLED = 'true';
const assert = require('assert');
const ejs = require('ejs');
const path = require('path');
const fs = require('fs');
const seo = require('../src/services/seo');
const router = require('../src/routes/index');
let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }
const render = (locals) => ejs.renderFile(path.join(__dirname, '../views/candidate-landing.ejs'), Object.assign({ free: true }, locals));
const strip = (h) => h.replace(/<style[\s\S]*?<\/style>/g, '');
const handler = (p) => { const l = router.stack.find((x) => x.route && x.route.path === p && x.route.methods.get); assert.ok(l, p + ' route exists'); return l.route.stack[0].handle; };

(async () => {
  await t('/free-year redirects permanently to the candidate page and keeps the query string', async () => {
    let out = null;
    const res = { redirect: (code, url) => { out = { code, url }; } };
    handler('/free-year')({ originalUrl: '/free-year?src=li-dm-rec&x=1' }, res);
    assert.deepStrictEqual(out, { code: 301, url: '/candidate-landing?src=li-dm-rec&x=1' });
    handler('/free-year')({ originalUrl: '/free-year' }, res);
    assert.deepStrictEqual(out, { code: 301, url: '/candidate-landing' });
  });

  await t('the candidate route says free when billing is off or the offer is on, and not when billing is on and the offer is off', () => {
    const run = (billing, offer) => {
      const keep = [process.env.BILLING_ENABLED, process.env.CANDIDATE_FREE_YEAR];
      process.env.BILLING_ENABLED = billing; if (offer === undefined) delete process.env.CANDIDATE_FREE_YEAR; else process.env.CANDIDATE_FREE_YEAR = offer;
      let locals; handler('/candidate-landing')({ query: {}, session: {} }, { render: (v, l) => { locals = l; } });
      process.env.BILLING_ENABLED = keep[0]; if (keep[1] === undefined) delete process.env.CANDIDATE_FREE_YEAR; else process.env.CANDIDATE_FREE_YEAR = keep[1];
      return locals.free;
    };
    assert.strictEqual(run('false', 'off'), true);
    assert.strictEqual(run('true', undefined), true);
    assert.strictEqual(run('true', 'off'), false);
  });

  await t('free copy: free button, free note, the toolkit box, the FAQ; no end date, no prices, no "AI"', async () => {
    const h = await render({});
    const t2 = strip(h);
    assert.ok(t2.includes('Build a profile that gets you noticed') && t2.includes('let your proof speak for you') && t2.includes('Get your free candidate toolkit') && t2.includes('No card needed.'));
    assert.ok(t2.includes('Sick of resumes that go nowhere?') && t2.includes('We can help.'), 'toolkit pitch');
    assert.ok(!t2.includes('Protections that depend on a recruiter'), 'orphan protections line removed');
    const top = t2.slice(0, t2.indexOf('Sick of resumes that go nowhere?'));
    assert.ok(top.length > 0 && !/recruiter/i.test(top.replace(/<[^>]*>/g, ' ')), 'nothing about recruiters above the toolkit box');
    assert.ok(t2.indexOf('Sick of resumes that go nowhere?') < t2.indexOf('Why PreCheckd for candidates'), 'the toolkit box sits right under the title and blurb');
    assert.ok(h.includes('class="pc-offer"') && t2.includes('Sick of resumes that go nowhere?') && t2.includes('Job Tracker:') && t2.includes('Verified Items:'));
    assert.ok(t2.includes('Is it really free?') && t2.includes('Who sees my information?') && t2.includes('Will you get me a job?'));
    assert.ok(!/free year|first year|\$79|\$15|\$120|forever|always free|founding/i.test(t2), 'no term, no prices, no forever');
    assert.ok(!/\bAI\b/.test(t2.slice(t2.indexOf('Sick of resumes that go nowhere?'))), 'no AI wording in the product description below the hero');
    assert.ok(!t2.includes('What you get'), 'the old What you get grid is replaced by the toolkit box');
    assert.ok(/href="\/candidate-signup"/.test(h));
  });

  await t('not free: plain Get verified, no free promises, no free FAQ entry', async () => {
    const t2 = strip(await render({ free: false }));
    assert.ok(t2.includes('Get verified') && !/Get verified free|FREE|No card needed|Is it really free/.test(t2));
  });

  await t('the checker page uses the same toolkit box and its links go to the candidate page', () => {
    const v = fs.readFileSync(path.join(__dirname, '../views/public-check.ejs'), 'utf8');
    assert.ok(v.includes("partials/toolkit-offer") && v.includes('/candidate-landing?src=checker'));
    assert.ok(!v.includes('/free-year'));
  });

  await t('nothing on the site links to /free-year any more, and the sitemap lists the candidate page instead', () => {
    for (const f of ['jobs-list.ejs', 'resources.ejs', 'public-check.ejs', 'job-tracker.ejs', 'candidate-landing.ejs']) {
      assert.ok(!fs.readFileSync(path.join(__dirname, '../views', f), 'utf8').includes('/free-year'), f);
    }
    assert.ok(!seo.STATIC_PATHS.includes('/free-year') && seo.STATIC_PATHS.includes('/candidate-landing'));
    assert.ok(!fs.existsSync(path.join(__dirname, '../views/free-year.ejs')));
  });

  console.log('\n' + n + ' passed'); process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
