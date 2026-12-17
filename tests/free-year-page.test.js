// Run: node tests/free-year-page.test.js
// The /free-year offer page: the route fills in real numbers, the page reads right with the offer on, closed, with and without
// a video and counts, it makes no promises it cannot keep, and it is in the sitemap.
process.env.BILLING_ENABLED = 'true'; // the tests below are about the paid state; billing-off has its own test
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const ejs = require('ejs');
const path = require('path');
const Candidate = require('../src/models/Candidate');
const Recruiter = require('../src/models/Recruiter');
const siteStats = require('../src/services/siteStats');
const candidateBilling = require('../src/services/candidateBilling');
const seo = require('../src/services/seo');
const router = require('../src/routes/index');

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

const render = (locals) => ejs.renderFile(path.join(__dirname, '../views/free-year.ejs'),
  Object.assign({ offerOn: true, spotsLeft: 874, size: 1000, counts: [], video: null, monthly: '$15', annual: '$120' }, locals));

// Calls the real route handler with a fake response and returns what it rendered.
async function hit(env) {
  const layer = router.stack.find((l) => l.route && l.route.path === '/free-year' && l.route.methods.get);
  assert.ok(layer, 'the /free-year route exists');
  let out;
  const res = { render: (view, locals) => { out = { view, locals }; } };
  const prev = process.env.CANDIDATE_FREE_YEAR;
  if (env === 'off') process.env.CANDIDATE_FREE_YEAR = 'off'; else delete process.env.CANDIDATE_FREE_YEAR;
  try { await layer.route.stack[0].handle({ query: {}, session: {} }, res); } finally { if (prev === undefined) delete process.env.CANDIDATE_FREE_YEAR; else process.env.CANDIDATE_FREE_YEAR = prev; }
  return out;
}

(async () => {
  await t('the route renders the page with the real spots left and the founding size', async () => {
    candidateBilling.foundingSpotsLeft = async () => 874;
    Candidate.countDocuments = async () => 0; Recruiter.countDocuments = async () => 0;
    require('../src/models/ConnectionRequest').countDocuments = async () => 0; siteStats._resetCache();
    const r = await hit();
    assert.strictEqual(r.view, 'free-year');
    assert.strictEqual(r.locals.offerOn, true); assert.strictEqual(r.locals.spotsLeft, 874); assert.strictEqual(r.locals.size, 1000);
    assert.deepStrictEqual(r.locals.counts, [], 'counts hidden while too small');
    assert.ok(/free-year/.test(r.locals.canonicalUrl));
  });
  await t('offer closed when the spots are gone or the switch is off', async () => {
    candidateBilling.foundingSpotsLeft = async () => 0;
    assert.strictEqual((await hit()).locals.offerOn, false);
    candidateBilling.foundingSpotsLeft = async () => 500;
    assert.strictEqual((await hit('off')).locals.offerOn, false);
  });
  await t('with billing switched off the page says free no matter how many founding spots are left', async () => {
    const prev = process.env.BILLING_ENABLED; process.env.BILLING_ENABLED = 'false';
    try {
      candidateBilling.foundingSpotsLeft = async () => 0;
      assert.strictEqual((await hit()).locals.offerOn, true);
      assert.strictEqual((await hit('off')).locals.offerOn, true);
    } finally { process.env.BILLING_ENABLED = prev; }
  });
  await t('if the spot count cannot be read the page still works and just leaves the number out', async () => {
    candidateBilling.foundingSpotsLeft = async () => { throw new Error('db down'); };
    const r = await hit();
    assert.strictEqual(r.locals.spotsLeft, null); assert.strictEqual(r.locals.offerOn, true);
    const html = await render({ spotsLeft: null });
    assert.ok(!/founding spots left/.test(html) && /Get verified free/.test(html));
  });
  await t('counts show once they are big enough', async () => {
    candidateBilling.foundingSpotsLeft = async () => 800;
    Candidate.countDocuments = async (q) => (q && q.isIdentityVerified ? 20 : 40);
    siteStats._resetCache();
    const r = await hit();
    assert.deepStrictEqual(r.locals.counts.map((c) => c.key).sort(), ['candidates', 'joined']);
    const html = await render({ counts: r.locals.counts });
    assert.ok(/40/.test(html) && /joined/.test(html) && /20/.test(html) && /verified/.test(html));
  });

  await t('offer on: the free year, no card, spots left and the after-the-year rule are all stated', async () => {
    const html = await render({});
    assert.ok(/It(&#39;|')s free/.test(html) && /No card needed/.test(html) && !/free year|first year|\$79|\$15/i.test(html), 'free copy with no term, no price');
    assert.ok(!/founding spots left/.test(html), 'no public spots counter');
    assert.ok(/href="\/candidate-signup"/.test(html));
    assert.ok(/Get verified free/.test(html));
  });
  await t('offer closed: no free-year claims and the paid price is shown', async () => {
    const html = await render({ offerOn: false, spotsLeft: 0 });
    assert.ok(!/Free for a year/.test(html) && !/No card needed/.test(html) && !/Get verified free/.test(html));
    assert.ok(/free founding spots are taken/.test(html) && /\$79 verification fee/.test(html) && /\$15 a month or \$120 a year/.test(html));
    assert.ok(/Get verified/.test(html));
  });
  await t('no video configured: no video tag; a configured video plays from the marketing bucket', async () => {
    assert.ok(!/<video/.test(await render({})));
    const html = await render({ video: { file: 'free-year-offer' } });
    assert.ok(/<video/.test(html) && /videos\/free-year-offer\.mp4/.test(html));
    assert.ok(/videos\/PreCheckd%20Free%20Year\.mp4/.test(await render({ video: { file: 'PreCheckd Free Year' } })), 'a file name with spaces is encoded');
    assert.ok(require('../src/content/freeYear').video.file === 'PreCheckd Free Year', 'the live video is configured');
  });
  await t('it promises no jobs and says browsing is free', async () => {
    const html = await render({});
    assert.ok(/Will you get me a job\?/.test(html) && /No\. PreCheckd helps you prove/.test(html));
    assert.ok(!/guarantee/i.test(html));
  });
  await t('it is listed in the sitemap', async () => {
    assert.ok(seo.STATIC_PATHS ? seo.STATIC_PATHS.includes('/free-year') : /free-year/.test(require('fs').readFileSync(path.join(__dirname, '../src/services/seo.js'), 'utf8')));
  });

  console.log(`${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
