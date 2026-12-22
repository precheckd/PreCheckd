// Run: node tests/faq-pages.test.js
// The public Q&A blocks: the markup matches the visible text, nothing breaks out of the script tag,
// and every public guide has its own questions.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const { faqJsonLd } = require('../src/utils/faq');
const faqs = require('../src/content/faqs');
const resources = require('../src/content/resources');

let n = 0;
function t(name, fn) { fn(); n++; console.log('ok  ' + name); }
const view = (f) => path.join(__dirname, '..', 'views', f);
const parse = (tag) => JSON.parse(tag.replace('<script type="application/ld+json">', '').replace('</script>', ''));

t('markup is a valid FAQPage with one entry per question', () => {
  const data = parse(faqJsonLd(faqs.CHECKER));
  assert.strictEqual(data['@type'], 'FAQPage');
  assert.strictEqual(data.mainEntity.length, faqs.CHECKER.length);
  assert.strictEqual(data.mainEntity[0].name, faqs.CHECKER[0].q);
  assert.strictEqual(data.mainEntity[0].acceptedAnswer.text, faqs.CHECKER[0].a);
});
t('a "<" in an answer cannot close the script tag', () => {
  const tag = faqJsonLd([{ q: 'q', a: 'a </script><b>' }]);
  assert.strictEqual((tag.match(/<\/script>/g) || []).length, 1);
  assert.strictEqual(parse(tag).mainEntity[0].acceptedAnswer.text, 'a </script><b>');
});
t('no list, no markup', () => {
  assert.strictEqual(faqJsonLd([]), '');
  assert.strictEqual(faqJsonLd(undefined), '');
});
t('every guide has questions, and every question has an answer', () => {
  resources.GUIDES.forEach((g) => {
    assert.ok(Array.isArray(g.faq) && g.faq.length >= 2, g.slug);
    g.faq.forEach((f) => assert.ok(f.q.endsWith('?') && f.a.length > 20, g.slug + ': ' + f.q));
  });
  [faqs.CHECKER, faqs.HUB].forEach((list) => list.forEach((f) => assert.ok(f.q.endsWith('?') && f.a.length > 20, f.q)));
});
t('the partial shows every question and answer, with markup escaped and apostrophes left readable', () => {
  const src = fs.readFileSync(view('partials/faq.ejs'), 'utf8');
  const html = ejs.render(src, { faq: [{ q: 'Isn\'t <b> ok?', a: 'Yes & no.' }], heading: 'H' });
  assert.ok(html.includes('<h2>H</h2>') && html.includes('Isn\'t &lt;b&gt; ok?') && html.includes('Yes &amp; no.'));
  assert.strictEqual(ejs.render(src, { faq: [] }).trim(), '');
});
t('tracker cost answer follows the free/paid switch', () => {
  const free = faqs.tracker({ offerOn: true, monthly: '$15', annual: '$120' });
  const paid = faqs.tracker({ offerOn: false, monthly: '$15', annual: '$120' });
  const cost = (l) => l.find((f) => f.q === 'What does it cost?').a;
  assert.ok(/free for candidates/.test(cost(free)) && !/\$/.test(cost(free)));
  assert.ok(cost(paid).includes('$15') && cost(paid).includes('$120'));
});
t('public answers never promise a price or "free forever", and never say AI', () => {
  const all = [].concat(faqs.CHECKER, faqs.HUB, faqs.tracker({ offerOn: true, monthly: '$1', annual: '$2' }), ...resources.GUIDES.map((g) => g.faq));
  all.forEach((f) => {
    assert.ok(!/forever|always free|never charge/i.test(f.a), f.q);
    assert.ok(!/\bAI\b|artificial intelligence/i.test(f.q + ' ' + f.a), f.q);
  });
});
t('the tracker page lists the same questions it marks up', () => {
  const faq = faqs.tracker({ offerOn: true, monthly: '$15', annual: '$120' });
  const src = fs.readFileSync(view('job-tracker.ejs'), 'utf8');
  const html = ejs.render(src.slice(src.indexOf('<div class="jt-faq">'), src.indexOf('</div>', src.indexOf('<div class="jt-faq">')) + 6), { faq });
  faq.forEach((f) => assert.ok(html.includes(f.q.replace(/'/g, '&#39;')), f.q));
});

console.log('\n' + n + ' tests passed');
