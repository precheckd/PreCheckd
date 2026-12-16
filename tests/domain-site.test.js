// Run: RESEND_API_KEY=re_test node tests/domain-site.test.js
// The website check: private addresses are never fetched, placeholder and parked pages are told apart from real
// sites, a site that blocks us is never called bad, and a new domain with no real site gets the stronger warning.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const site = require('../src/services/domainSite');
let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

const page = (body, extra = {}) => Object.assign({ status: 200, headers: {}, body, location: null }, extra);
const pub = (ip = '93.184.216.34') => async () => [{ address: ip, family: 4 }];

(async () => {
  await t('private, loopback, link-local and reserved addresses are refused; public ones pass', () => {
    ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '2001:db8::1', 'nope']
      .forEach((ip) => assert.strictEqual(site.isPublicIp(ip), false, ip));
    ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111'].forEach((ip) => assert.strictEqual(site.isPublicIp(ip), true, ip));
  });

  await t('the exact page from the screenshot ("Not configured") is a placeholder', () => {
    assert.strictEqual(site.classify(page('Not configured'), 'solaridelta.com').status, 'placeholder');
  });
  await t('server default pages, parked pages and blank pages are placeholders', () => {
    ['<html><title>Welcome to nginx!</title><body><h1>Welcome to nginx!</h1></body></html>',
      '<html><body>This domain is for sale. Buy this domain today.</body></html>',
      '<html><head><title>Apache2 Ubuntu Default Page: It works</title></head><body>x</body></html>',
      '<html><body>Account Suspended</body></html>',
      '<html><body><h1>Coming soon</h1></body></html>',
      '<html><head></head><body></body></html>'].forEach((b) => assert.strictEqual(site.classify(page(b), 'a.com').status, 'placeholder', b));
    assert.strictEqual(site.classify(page('<html><body>Hello</body></html>'), 'hugedomains.com').status, 'placeholder');
  });
  await t('a real page, a long page that says coming soon in one place, and a script-built app are live', () => {
    const real = '<html><head><title>Acme Staffing</title></head><body><nav><a href="/jobs">Jobs</a></nav>' + '<p>We place engineers across the country.</p>'.repeat(30) + '</body></html>';
    assert.strictEqual(site.classify(page(real), 'acme.com').status, 'live');
    assert.strictEqual(site.classify(page(real + '<p>New office coming soon</p>'), 'acme.com').status, 'live');
    assert.strictEqual(site.classify(page('<html><body><div id="root"></div><script src="/app.js"></script></body></html>'), 'app.com').status, 'live');
  });
  await t('a site that refuses our checker is "blocked", never a warning', () => {
    [403, 429, 401].forEach((s) => assert.strictEqual(site.classify(page('Forbidden', { status: s }), 'a.com').status, 'blocked'));
    assert.strictEqual(site.classify(page('<title>Just a moment...</title>', { status: 503 }), 'a.com').status, 'blocked');
    assert.strictEqual(site.isNoSite({ status: 'blocked' }), false);
    assert.strictEqual(site.isNoSite({ status: 'unknown' }), false);
    assert.strictEqual(site.isNoSite({ status: 'live' }), false);
  });
  await t('a missing or broken home page is "unreachable"', () => {
    [404, 410, 500, 502].forEach((s) => assert.strictEqual(site.classify(page('x', { status: s }), 'a.com').status, 'unreachable'));
    assert.strictEqual(site.isNoSite({ status: 'unreachable' }), true);
    assert.strictEqual(site.isNoSite({ status: 'placeholder' }), true);
  });

  await t('check: a domain pointing at a private address is never requested', async () => {
    let called = 0;
    const r = await site.check('evil.example', { lookup: pub('169.254.169.254'), request: async () => { called++; return page('secret'); } });
    assert.strictEqual(called, 0); assert.strictEqual(r.status, 'unknown');
  });
  await t('check: one private address among public ones is enough to refuse', async () => {
    let called = 0;
    const r = await site.check('mixed.example', { lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }], request: async () => { called++; return page('x'); } });
    assert.strictEqual(called, 0); assert.strictEqual(r.status, 'unknown');
  });
  await t('check: a redirect to a private address is stopped on the next hop', async () => {
    const seen = [];
    const lookup = async (h) => (h === 'a.example' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]);
    const request = async (url) => { seen.push(url); return page('', { status: 302, location: 'https://internal.example/admin' }); };
    const r = await site.check('a.example', { lookup, request });
    assert.ok(!seen.some((u) => u.includes('internal.example')), 'must not request the internal host');
    assert.notStrictEqual(r.status, 'live');
  });
  await t('check: redirects are followed up to three, and a redirect loop ends as unknown', async () => {
    const request = async () => page('', { status: 301, location: 'https://loop.example/' });
    const r = await site.check('loop.example', { lookup: pub(), request });
    assert.strictEqual(r.status, 'unknown');
  });
  await t('check: bare domain redirecting to www. and loading is live, reporting the final host', async () => {
    const request = async (url) => (url.startsWith('https://acme.com') ? page('', { status: 301, location: 'https://www.acme.com/' }) : page('<title>Acme</title>' + '<p>Real content here for people.</p>'.repeat(20) + '<a href="/x">x</a>'));
    const r = await site.check('acme.com', { lookup: pub(), request });
    assert.deepStrictEqual(r, { status: 'live', host: 'www.acme.com' });
  });
  await t('check: nothing resolves = none; a DNS hiccup = unknown, never none', async () => {
    assert.strictEqual((await site.check('gone.example', { lookup: async () => [], request: async () => page('x') })).status, 'none');
    assert.strictEqual((await site.check('flaky.example', { lookup: async () => null, request: async () => page('x') })).status, 'unknown');
  });
  await t('check: refused connections are unreachable; timeouts are only unknown', async () => {
    const refuse = async () => { throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); };
    const slow = async () => { throw Object.assign(new Error('x'), { code: 'ETIMEOUT' }); };
    assert.strictEqual((await site.check('down.example', { lookup: pub(), request: refuse })).status, 'unreachable');
    assert.strictEqual((await site.check('slow.example', { lookup: pub(), request: slow })).status, 'unknown');
  });
  await t('check: https failing but plain http working counts as live', async () => {
    const request = async (url) => { if (url.startsWith('https:')) throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); return page('<title>Old Co</title>' + '<p>Some real company text goes here.</p>'.repeat(20) + '<a href="/a">a</a>'); };
    assert.strictEqual((await site.check('oldco.example', { lookup: pub(), request })).status, 'live');
  });
  await t('check: never throws, even if the lookup itself blows up', async () => {
    const r = await site.check('boom.example', { lookup: async () => { throw new Error('boom'); }, request: async () => page('x') });
    assert.strictEqual(r.status, 'unknown');
  });

  await t('both checker pages show the website row and the stronger "new domain, no working website" warning', () => {
    const pubJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'public-check.js'), 'utf8');
    const logged = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'scam-check.js'), 'utf8');
    [pubJs, logged].forEach((js) => {
      assert.ok(js.includes('placeholder page') && js.includes("couldn't load a working website") || js.includes('couldn\\\'t load a working website'));
      assert.ok(js.includes('new domain and we couldn') && js.includes('load a working website at it'));
      assert.ok(js.includes('wouldn') && js.includes('either way'));
    });
  });

  await t('a site that never answers is a neutral note alone and counts as "no working site" only when the domain is new', async () => {
    const slow = await site.check('slow-scam-example.com', { lookup: pub(), request: async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' }); } });
    assert.strictEqual(slow.status, 'unknown');
    assert.strictEqual(site.isTimedOut(slow), true);
    assert.strictEqual(site.isNoLoad(slow), true);
    assert.strictEqual(site.isNoSite(slow), false);           // still never a warning by itself
    assert.strictEqual(site.isTimedOut({ status: 'unknown', detail: 'unsafe_address' }), false);
    assert.strictEqual(site.isNoLoad({ status: 'unknown' }), false);
    assert.strictEqual(site.isNoLoad({ status: 'live' }), false);
    assert.strictEqual(site.isNoLoad({ status: 'blocked' }), false);
    assert.strictEqual(site.isNoLoad({ status: 'unreachable' }), true);
  });
  await t('both checker pages show a neutral "couldn\'t load a website" row when the result is unknown', () => {
    ['public-check.js', 'scam-check.js'].forEach((f) => {
      const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', f), 'utf8');
      assert.ok(js.includes("st === 'unknown'") && js.includes('load a website at this domain') && js.includes('just a slow server'));
    });
  });

  await t('name lookup: links are built from the name and the company word, and junk names are ignored', () => {
    const L = require('../public/js/sender-lookup');
    assert.strictEqual(L.cleanName("  Kellen   Donovan <script>x</script> "), 'Kellen Donovan script x script');
    assert.strictEqual(L.cleanName('<>'), ''); assert.strictEqual(L.cleanName('A'), ''); assert.strictEqual(L.cleanName(null), '');
    assert.strictEqual(L.cleanName("Zoë O'Neill-Hughes"), "Zoë O'Neill-Hughes");
    assert.strictEqual(L.companyWord('anchorcold.co', false), 'anchorcold');
    assert.strictEqual(L.companyWord('mail.acme.co.uk', false), 'acme');
    assert.strictEqual(L.companyWord('acme.co.uk', false), 'acme');
    assert.strictEqual(L.companyWord('gmail.com', true), '');
    const ls = L.links('Kellen Donovan', 'anchorcold.co', false);
    assert.strictEqual(ls.length, 2);
    assert.strictEqual(ls[0].url, 'https://www.linkedin.com/search/results/people/?keywords=Kellen%20Donovan%20anchorcold');
    assert.ok(ls[1].url.startsWith('https://www.google.com/search?q=%22Kellen%20Donovan%22%20anchorcold'));
    assert.strictEqual(L.links('Pat Lee', 'gmail.com', true).length, 2);
    assert.deepStrictEqual(L.links('', 'a.com', false), []);
    ls.forEach((l) => assert.ok(/^https:\/\/www\.(linkedin|google)\.com\//.test(l.url)));
  });
  await t('name lookup: both pages have a name field, load the helper, and the name never goes to the server', () => {
    const rd = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.ok(rd('views/public-check.ejs').includes('id="public-check-name"') && rd('views/public-check.ejs').includes('/js/sender-lookup.js'));
    assert.ok(rd('views/scam-check.ejs').includes('id="email-checker-name"') && rd('views/scam-check.ejs').includes('/js/sender-lookup.js'));
    assert.ok(!/body: JSON\.stringify\(\{[^}]*name/.test(rd('public/js/public-check.js')) && !/body: JSON\.stringify\(\{[^}]*name/.test(rd('public/js/scam-check.js')));
    assert.ok(rd('public/js/public-check.js').includes('SenderLookup.box') && rd('public/js/scam-check.js').includes('SenderLookup.box'));
  });
  await t('name lookup: the box is just buttons with a name (LinkedIn first, same style), empty without one, and escapes everything', () => {
    const L = require('../public/js/sender-lookup');
    const b = L.box('Kellen Donovan', 'anchorcold.co', false);
    assert.ok(!b.includes('lk-box') && !b.includes('Check the person'));
    assert.ok(b.indexOf('Find them on LinkedIn') < b.indexOf('Search the web'));
    assert.ok(b.includes('linkedin.com/search/results/people/?keywords=Kellen%20Donovan%20anchorcold'));
    assert.ok((b.match(/btn-primary/g) || []).length === 2 && !b.includes('btn-secondary') && b.includes('target="_blank" rel="noopener noreferrer"'));
    assert.strictEqual(L.box('', 'anchorcold.co', false), '');
    const x = L.box('<img src=x onerror=1>', 'a.com', false);
    assert.ok(!x.includes('<img'));
  });

  console.log('\n' + n + ' passed'); process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
