// Run: node tests/redirect-hosts.test.js
// precheckd.academy (and www) send visitors to precheckd.com, keeping the path; every other host is untouched.
const assert = require('assert');
const { redirectHosts } = require('../src/middleware/redirectHosts');
let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }
function run(mw, hostname, originalUrl = '/') {
  const out = { next: false };
  mw({ hostname, originalUrl }, { redirect: (code, url) => { out.code = code; out.url = url; } }, () => { out.next = true; });
  return out;
}
(async () => {
  const mw = redirectHosts();
  await t('the academy domain and its www go to precheckd.com with a permanent redirect', () => {
    assert.deepStrictEqual(run(mw, 'precheckd.academy'), { next: false, code: 301, url: 'https://precheckd.com/' });
    assert.strictEqual(run(mw, 'www.precheckd.academy').url, 'https://precheckd.com/');
  });
  await t('path and query are kept, and the host match ignores case', () => {
    assert.strictEqual(run(mw, 'PreCheckd.Academy', '/is-this-recruiter-real?src=x').url, 'https://precheckd.com/is-this-recruiter-real?src=x');
  });
  await t('precheckd.com, admin, demo, and the onrender address are never redirected', () => {
    ['precheckd.com', 'www.precheckd.com', 'admin.precheckd.com', 'demo.precheckd.com', 'precheckd.onrender.com', 'localhost'].forEach((h) => {
      const r = run(mw, h);
      assert.ok(r.next && !r.code, h);
    });
  });
  await t('hosts and destination can be overridden', () => {
    const m = redirectHosts({ hosts: ['a.test'], origin: 'https://b.test/' });
    assert.strictEqual(run(m, 'a.test', '/x').url, 'https://b.test/x');
  });
  console.log('\n' + n + ' passed'); process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
