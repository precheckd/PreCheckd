// Run: RESEND_API_KEY=re_test node tests/job-tracker-page.test.js
// The /job-tracker page: it renders with the offer on and off, it describes only what the tracker really does, the example is
// labeled as an example, public copy never says "AI", the wording matches the candidate page, and it is in the sitemap.
process.env.BILLING_ENABLED = 'true'; // the tests below are about the paid state; billing-off has its own test
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const ejs = require('ejs');
const path = require('path');
const fs = require('fs');
const candidateBilling = require('../src/services/candidateBilling');
const seo = require('../src/services/seo');
const router = require('../src/routes/index');
let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }
const faqs = require('../src/content/faqs');
const render = (locals) => {
  const l = Object.assign({ offerOn: true, size: 1000, monthly: '$15', annual: '$120' }, locals);
  return ejs.renderFile(path.join(__dirname, '../views/job-tracker.ejs'), Object.assign({ faq: faqs.tracker(l) }, l));
};

async function hit(env) {
  const layer = router.stack.find((l) => l.route && l.route.path === '/job-tracker' && l.route.methods.get);
  assert.ok(layer, 'the /job-tracker route exists');
  let out;
  const res = { render: (view, locals) => { out = { view, locals }; } };
  const prev = process.env.CANDIDATE_FREE_YEAR;
  if (env === 'off') process.env.CANDIDATE_FREE_YEAR = 'off'; else delete process.env.CANDIDATE_FREE_YEAR;
  try { await layer.route.stack[0].handle({ query: {}, session: {} }, res); } finally { if (prev === undefined) delete process.env.CANDIDATE_FREE_YEAR; else process.env.CANDIDATE_FREE_YEAR = prev; }
  return out;
}

(async () => {
  await t('the route renders the page with the offer on, and off when the free year is off or the spots are gone', async () => {
    candidateBilling.foundingSpotsLeft = async () => 874;
    let r = await hit();
    assert.strictEqual(r.view, 'job-tracker');
    assert.strictEqual(r.locals.offerOn, true);
    assert.ok(r.locals.pageTitle && r.locals.metaDescription && r.locals.canonicalUrl.endsWith('/job-tracker'));
    assert.strictEqual(r.locals.monthly, '$15'); assert.strictEqual(r.locals.annual, '$120');
    r = await hit('off');
    assert.strictEqual(r.locals.offerOn, false);
    candidateBilling.foundingSpotsLeft = async () => 0;
    r = await hit();
    assert.strictEqual(r.locals.offerOn, false);
    candidateBilling.foundingSpotsLeft = async () => { throw new Error('db down'); };
    r = await hit();
    assert.strictEqual(r.view, 'job-tracker');        // a database error never takes the page down
  });

  await t('with billing switched off the page says free even when the founding spots are gone', async () => {
    const prev = process.env.BILLING_ENABLED; process.env.BILLING_ENABLED = 'false';
    try {
      candidateBilling.foundingSpotsLeft = async () => 0;
      assert.strictEqual((await hit()).locals.offerOn, true);
    } finally { process.env.BILLING_ENABLED = prev; }
  });

  await t('offer on: the hook, the example (labeled), the three steps and the free wording', async () => {
    const h = await render({});
    assert.ok(h.includes('Hundreds of applications?') && h.includes('Sick of keeping them all straight?') && h.includes('We do it for you'));
    assert.ok(!h.includes('jt-sub"'), 'no sentence under the title');
    assert.ok(!h.includes('How it works'), 'no How it works title');
    assert.ok(/<aside class="jt-offer"[\s\S]*Get verified free[\s\S]*href="\/candidate-signup"/.test(h), 'signup advert sits in a side panel');
    assert.ok(h.indexOf('class="jt-main"') < h.indexOf('<aside class="jt-offer"'), 'panel is beside the page, after the main column in the markup');
    assert.ok(h.indexOf('</h1>') < h.indexOf('Get your new email') && h.indexOf('Get your new email') < h.indexOf('href="/candidate-signup"'), 'steps sit right under the headline, before the buttons');
    assert.ok(h.indexOf('<b>1</b>') < h.indexOf('<b>2</b>') && h.indexOf('<b>2</b>') < h.indexOf('<b>3</b>'), 'steps read 1, 2, 3');
    assert.ok(!h.includes('jt-badge"'), 'no pill over the title');
    assert.ok(h.includes('Get verified free') && h.includes('No card needed'));
    assert.ok(/class="jt-example-tag">Example</.test(h));
    assert.ok(h.includes('Get your new email') && h.includes('Use your new email') && h.includes('Watch it work'));
    assert.ok(h.includes("It's free for candidates, with no card needed.") && !/free year|first year|\$79|\$15|\$120/i.test(h.replace(/<style[\s\S]*?<\/style>/g, '')), 'free copy, no term, no prices');
    assert.ok(h.includes('href="/candidate-signup"') && h.includes('href="/candidate-landing"'));
  });

  await t('offer off: no free-year promises, cost includes the $79 fee, button says Get verified', async () => {
    const h = await render({ offerOn: false });
    assert.ok(!h.includes('Get verified free') && !h.includes('No card needed'));
    assert.ok(!/FREE toolkit|Get verified free/.test(h), 'offer-off: the side panel makes no free promises');
    assert.ok(h.includes('Get verified') && h.includes('$79 verification fee') && h.includes('$15 a month or $120 a year'));
  });

  await t('it only claims what the tracker does: updates from clear emails with Undo, asks when unsure, 14-day flag, CSV, add by hand, own address only', async () => {
    const h = await render({});
    ['Undo', 'We ask first', 'No reply after 14 days'.replace('No reply', 'no reply'), 'CSV', 'add every job by hand', 'only sees mail sent to your PreCheckd address'].forEach((s) => assert.ok(h.includes(s), s));
    assert.ok(!/\bAI\b|artificial|machine learning/i.test(h.replace(/<style[\s\S]*?<\/style>/g, '')), 'public copy never says AI');
    assert.ok(!/\d+%|\d+ (million|thousand)|guarantee|best|#1/i.test(h.replace(/<style[\s\S]*?<\/style>/g, '').replace(/\$\d+/g, '')), 'no stats or superlatives');
  });

  await t('the 14-day flag on the page matches the tracker', () => {
    assert.ok(/NO_REPLY_DAYS = 14/.test(fs.readFileSync(path.join(__dirname, '../src/routes/tracker.js'), 'utf8')));
  });

  await t('/job-tracker is in the sitemap list and not blocked from crawling', async () => {
    assert.ok(seo.STATIC_PATHS.includes('/job-tracker'));
    assert.ok(!seo.PRIVATE_PATHS.some((p) => '/job-tracker'.startsWith(p)));
  });

  console.log('\n' + n + ' passed'); process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
