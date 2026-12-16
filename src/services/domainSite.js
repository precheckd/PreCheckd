// Does this email domain show a real website? Used by both recruiter-email checkers.
//
// This is the one place the checkers connect to a domain a stranger typed in, so it is deliberately careful:
//  - only ports 80 and 443, only http(s), at most 3 redirects, a short total time limit, and at most 64 KB read;
//  - every host (the domain and each redirect target) is resolved first and refused unless EVERY address is a public
//    one, so a made-up domain can't point us at an internal or private address;
//  - the connection is pinned to the address we checked, so the name can't resolve to something else a moment later;
//  - nothing is sent but a plain GET with no cookies, and nothing is stored.
// Results: live | placeholder | unreachable | blocked | unknown | none.
//   placeholder = a page that is blank, parked, for sale, a server default page, or says "not configured".
//   blocked     = the site refused our checker (bot protection); we can't say either way, so it is never a warning.
//   unknown     = we couldn't tell (timeout, odd error, unsafe address); never a warning.
//   none        = the domain has no web address at all.
const dns = require('dns').promises;
const net = require('net');
const http = require('http');
const https = require('https');

const TOTAL_MS = 6000;
const REQUEST_MS = 4000;
const MAX_BYTES = 64 * 1024;
const MAX_REDIRECTS = 3;
const CACHE_MS = 6 * 60 * 60 * 1000;
const UA = 'PreCheckdSiteCheck/1.0 (+https://precheckd.com/is-this-recruiter-real)';

// --- addresses -------------------------------------------------------------------------------------------------
function ipv4Public(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = p;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;               // carrier-grade NAT
  if (a === 169 && b === 254) return false;                         // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function ipv6Public(ip) {
  const s = ip.toLowerCase();
  const mapped = s.match(/^(?:0*:)*:?ffff:(\d+\.\d+\.\d+\.\d+)$/) || s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Public(mapped[1]);
  if (s === '::' || s === '::1') return false;
  const first = parseInt(s.split(':')[0] || '0', 16);
  if (Number.isNaN(first)) return false;
  if ((first & 0xfe00) === 0xfc00) return false;                    // fc00::/7 private
  if ((first & 0xffc0) === 0xfe80) return false;                    // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return false;                    // multicast
  if (s.startsWith('2001:db8') || s.startsWith('64:ff9b')) return false;
  return true;
}

function isPublicIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) return ipv4Public(ip);
  if (v === 6) return ipv6Public(ip);
  return false;
}

// --- reading the page ------------------------------------------------------------------------------------------
const PARKING_HOSTS = /(^|\.)(sedoparking|sedo|hugedomains|afternic|dan|parkingcrew|bodis|above|undeveloped|parked-content|domainmarket|uniregistry)\.(com|net|org|co)$/i;
const STRONG = [
  /not configured/, /domain (is )?(currently )?(parked|for sale)/, /this domain (is |may be |has been )?(for sale|parked|registered)/,
  /buy this domain/, /domain parking/, /parked (free|domain|page)/, /default (web )?(site|page)\b/, /welcome to nginx/,
  /apache2? (ubuntu |debian |centos )?default page/, /test page for the (apache|nginx)/, /\bit works!/, /iis windows server/,
  /^index of \//, /account suspended/, /site not found/, /(web)?site (is )?not (found|available|configured)/,
  /no (web)?site (is )?configured/, /default server/, /nothing here yet/, /domain (name )?(has )?expired/,
];
const WEAK = [/coming soon/, /under construction/, /future home of/, /launching soon/, /website coming/];

function visibleText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
}

// Turn one finished response into a result. Pure, so it is easy to test.
function classify(res, host) {
  const status = res.status;
  const body = String(res.body || '');
  const headers = res.headers || {};
  const lowerAll = body.slice(0, 4000).toLowerCase();
  const botWall = /just a moment|attention required|checking your browser|enable javascript and cookies|captcha|access denied|request blocked/.test(lowerAll)
    || headers['cf-mitigated'] === 'challenge';
  if ([401, 403, 406, 429, 999].includes(status) || (status === 503 && botWall) || (botWall && status < 400 && body.length < 4000)) return { status: 'blocked', host };
  if (status === 404 || status === 410 || status >= 500 || status < 200) return { status: 'unreachable', host, detail: 'error_page' };
  if (status >= 300) return { status: 'unknown', host };

  if (PARKING_HOSTS.test(host)) return { status: 'placeholder', host, detail: 'parked' };
  const title = ((body.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const text = visibleText(body);
  const hay = (title + ' ' + text.toLowerCase()).trim();
  if (STRONG.some((re) => re.test(hay))) return { status: 'placeholder', host, detail: 'placeholder_text' };
  if (text.length < 400 && WEAK.some((re) => re.test(hay))) return { status: 'placeholder', host, detail: 'coming_soon' };
  // A blank page is only a placeholder when it has nothing a real site would have (a script app is blank until it loads).
  const hasStuff = /<(script[^>]+src|iframe|img|a\s|link[^>]+stylesheet|video|canvas|form)/i.test(body);
  if (text.length < 25 && !title && !hasStuff) return { status: 'placeholder', host, detail: 'blank' };
  return { status: 'live', host };
}

// --- the connection --------------------------------------------------------------------------------------------
async function lookupAll(host) {
  try {
    return await dns.lookup(host, { all: true });
  } catch (e) {
    return e && (e.code === 'ENOTFOUND' || e.code === 'ENODATA') ? [] : null;   // [] = clearly none, null = couldn't tell
  }
}

// One GET, pinned to `ip`. Resolves { status, headers, body, location }; rejects with the underlying error.
function realRequest(urlStr, ip) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const fam = net.isIP(ip);
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: (u.pathname || '/') + (u.search || ''),
      method: 'GET', timeout: REQUEST_MS, servername: u.hostname,
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'Accept-Encoding': 'identity' },
      lookup: (_h, opts, cb) => (opts && opts.all ? cb(null, [{ address: ip, family: fam }]) : cb(null, ip, fam)),
    }, (res) => {
      const chunks = []; let size = 0; let done = false;
      const finish = () => { if (done) return; done = true; resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).subarray(0, MAX_BYTES).toString('utf8'), location: res.headers.location || null }); };
      res.on('data', (c) => { chunks.push(c); size += c.length; if (size >= MAX_BYTES) { finish(); req.destroy(); } });
      res.on('end', finish); res.on('close', finish); res.on('error', finish);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })));
    req.on('error', reject);
    req.end();
  });
}

const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPROTO', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER']);

// Follow up to MAX_REDIRECTS, re-checking the address of every host on the way.
async function fetchChain(startUrl, deps, deadline) {
  let url = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (Date.now() > deadline) return { status: 'unknown' };
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || (u.port && !['80', '443'].includes(u.port))) return { status: 'unknown' };
    const addrs = await deps.lookup(u.hostname);
    if (addrs === null) return { status: 'unknown' };
    if (!addrs.length) return { status: 'none' };
    if (!addrs.every((a) => isPublicIp(a.address))) return { status: 'unknown', detail: 'unsafe_address' };
    let res;
    try { res = await deps.request(url, addrs[0].address); } catch (e) {
      return { status: e && UNREACHABLE_CODES.has(e.code) ? 'unreachable' : 'unknown', detail: e && e.code };
    }
    if (res.status >= 300 && res.status < 400 && res.location) {
      try { url = new URL(res.location, url).toString(); } catch (e) { return { status: 'unknown' }; }
      continue;
    }
    return classify(res, u.hostname);
  }
  return { status: 'unknown', detail: 'too_many_redirects' };
}

const cache = new Map();
const DEFAULT_DEPS = { lookup: lookupAll, request: realRequest };

// check('example.com') -> { status, host? }. Never throws.
async function check(domain, deps = DEFAULT_DEPS, now = Date.now()) {
  const d = String(domain || '').toLowerCase();
  const hit = deps === DEFAULT_DEPS ? cache.get(d) : null;
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  const deadline = now + TOTAL_MS;
  let value;
  try {
    const work = (async () => {
      let r = await fetchChain('https://' + d + '/', deps, deadline);
      if (['unreachable', 'unknown', 'none'].includes(r.status) && Date.now() < deadline) {
        // Plain http if the secure address failed, then www. if the bare domain has nothing.
        const alt = await fetchChain('http://' + d + '/', deps, deadline);
        if (alt.status === 'live' || alt.status === 'placeholder' || alt.status === 'blocked') r = alt;
        else if (r.status === 'none' && alt.status !== 'none') r = alt;
      }
      if (['unreachable', 'none'].includes(r.status) && !d.startsWith('www.') && Date.now() < deadline) {
        const w = await fetchChain('https://www.' + d + '/', deps, deadline);
        if (['live', 'placeholder', 'blocked'].includes(w.status)) r = w;
        else if (r.status === 'none' && w.status !== 'none') r = w;
      }
      return r;
    })();
    let timer;
    const stop = new Promise((resolve) => { timer = setTimeout(() => resolve({ status: 'unknown', detail: 'timeout' }), TOTAL_MS); });
    value = await Promise.race([work, stop]).finally(() => clearTimeout(timer));
  } catch (e) { value = { status: 'unknown' }; }
  if (deps === DEFAULT_DEPS && value.status !== 'unknown') {
    if (cache.size > 2000) cache.clear();
    cache.set(d, { at: now, value });
  }
  return value;
}

function reset() { cache.clear(); }

// Bad enough to count as "no working website" when stacked with a new domain.
const isNoSite = (site) => Boolean(site) && ['placeholder', 'unreachable', 'none'].includes(site.status);
// A server that never answers (common with throwaway scam domains) times out. On its own that stays a neutral note,
// because a slow real site also times out; stacked with a new domain it counts like "no working website".
const TIMEOUT_CODES = new Set(['timeout', 'ETIMEOUT', 'ETIMEDOUT', 'ECONNABORTED']);
const isTimedOut = (site) => Boolean(site) && site.status === 'unknown' && TIMEOUT_CODES.has(site.detail);
const isNoLoad = (site) => isNoSite(site) || isTimedOut(site);

module.exports = { check, classify, isPublicIp, isNoSite, isTimedOut, isNoLoad, reset, visibleText, _request: realRequest };
