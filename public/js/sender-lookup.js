// Builds the "look this person up" links for the recruiter checkers. Runs in the browser only: the name the visitor
// types is used to make the links and is never sent to our server. Also loads in Node so it can be tested.
(function (root) {
  var MULTI = { co: 1, com: 1, org: 1, net: 1, gov: 1, edu: 1, ac: 1 };

  // Letters (any language), spaces, and . ' - only; tidy spacing; at most 80 characters; at least two letters.
  function cleanName(raw) {
    var s = String(raw == null ? '' : raw).replace(/[^\p{L}\s.'’-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    return (s.replace(/[^\p{L}]/gu, '').length >= 2) ? s : '';
  }

  // "anchorcold.co" -> "anchorcold"; "acme.co.uk" -> "acme". Free mail providers have no company, so ''.
  function companyWord(domain, freeProvider) {
    if (freeProvider) return '';
    var parts = String(domain || '').toLowerCase().split('.').filter(Boolean);
    if (parts.length < 2) return '';
    var n = parts.length;
    var word = (n >= 3 && parts[n - 1].length === 2 && MULTI[parts[n - 2]]) ? parts[n - 3] : parts[n - 2];
    return /^[a-z0-9-]{2,63}$/.test(word) ? word : '';
  }

  function linkedIn(q) { return 'https://www.linkedin.com/search/results/people/?keywords=' + encodeURIComponent(q); }
  function google(q) { return 'https://www.google.com/search?q=' + encodeURIComponent(q); }

  // Returns [] when there is no usable name, otherwise a few { label, url } links.
  function links(rawName, domain, freeProvider) {
    var name = cleanName(rawName);
    if (!name) return [];
    var company = companyWord(domain, freeProvider);
    var out = [];
    if (company) {
      out.push({ label: 'Find them on LinkedIn', url: linkedIn(name + ' ' + company) });
      out.push({ label: 'LinkedIn, name only', url: linkedIn(name) });
      out.push({ label: 'Search the web for them', url: google('"' + name + '" ' + company) });
    } else {
      out.push({ label: 'Find them on LinkedIn', url: linkedIn(name) });
      out.push({ label: 'Search the web for them', url: google('"' + name + '" recruiter') });
    }
    return out;
  }

  function esc(v) { return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

  // The "Check the person" block both checker pages show: big buttons when a name was entered, a short nudge when not.
  function box(rawName, domain, freeProvider) {
    var ls = links(rawName, domain, freeProvider);
    var head = '<div class="lk-title">Check the person</div>';
    if (!ls.length) {
      return '<div class="lk-box lk-empty">' + head + '<div class="lk-sub">Add their name in the box above and check again for a one-click LinkedIn and web lookup.</div></div>';
    }
    var btns = ls.map(function (l, i) {
      return '<a class="btn ' + (i === 0 ? 'btn-primary' : 'btn-secondary') + '" href="' + esc(l.url) + '" target="_blank" rel="noopener noreferrer">' + esc(l.label) + ' &rarr;</a>';
    }).join('');
    return '<div class="lk-box">' + head + '<div class="lk-sub">Look for a profile that matches the company, a real work history and real connections. A scammer\'s name often has no match, or a profile that doesn\'t fit.</div><div class="lk-btns">' + btns + '</div></div>';
  }

  var api = { cleanName: cleanName, companyWord: companyWord, links: links, box: box };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SenderLookup = api;
})(typeof window !== 'undefined' ? window : this);
