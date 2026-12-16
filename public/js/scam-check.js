(function () {
  const form = document.getElementById('email-checker-form');
  if (!form) return;

  const input = document.getElementById('email-checker-input');
  const button = document.getElementById('email-checker-btn');
  const nameInput = document.getElementById('email-checker-name');
  const resultsBox = document.getElementById('email-checker-results');
  const lookupBox = document.getElementById('email-checker-lookup');

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str == null ? '' : String(str);
    return div.innerHTML;
  }

  form.addEventListener('submit', async function (e) {
    e.preventDefault();

    const email = input.value.trim();
    if (!email) return;

    button.disabled = true;
    button.textContent = 'Checking...';
    resultsBox.classList.remove('visible');
    resultsBox.innerHTML = '';
    if (lookupBox) lookupBox.innerHTML = '';

    try {
      const response = await fetch('/api/email-checker/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });

      const data = await response.json();

      if (!response.ok) {
        resultsBox.innerHTML = `<p class="sc-error">${escapeHtml(data.error || 'Something went wrong.')}</p>`;
        resultsBox.classList.add('visible');
        return;
      }

      let html = '';
      if (lookupBox) lookupBox.innerHTML = window.SenderLookup ? window.SenderLookup.box(nameInput ? nameInput.value : '', data.domain, data.freeProvider) : '';
      const domain = escapeHtml(data.domain);

      if (data.domainCheck) {
        if (data.domainCheck.verified && data.domainCheck.registeredYear) {
          html += `<div class="sc-result-row"><strong>Domain (${domain}):</strong> registered since ${escapeHtml(data.domainCheck.registeredYear)}.</div>`;
        } else {
          html += `<div class="sc-result-row"><strong>Domain (${domain}):</strong> <span class="sc-flag">registration age could not be confirmed as established</span> — newer or unverified domains can be a scam indicator.</div>`;
        }
      } else if (data.domainCheckError) {
        html += `<div class="sc-error">${escapeHtml(data.domainCheckError)}</div>`;
      }

      if (data.stacked) {
        html += `<div class="sc-result-row"><strong>Be careful:</strong> <span class="sc-flag">this is a new domain and we couldn't load a working website at it.</span> That combination is common with scam and throwaway senders. Don't click links or share personal details until you've confirmed this person another way.</div>`;
      }

      if (data.site) {
        const st = data.site.status;
        if (st === 'placeholder') {
          html += `<div class="sc-result-row"><strong>Website:</strong> <span class="sc-flag">the domain has no real website. It shows an empty or placeholder page.</span> Real companies almost always have one, so be careful.</div>`;
        } else if (st === 'unreachable') {
          html += `<div class="sc-result-row"><strong>Website:</strong> <span class="sc-flag">we couldn't load a working website at this domain.</span> Real companies almost always have one, so be careful.</div>`;
        } else if (st === 'blocked') {
          html += `<div class="sc-result-row"><strong>Website:</strong> the site wouldn't let our checker look at it, so we can't say either way.</div>`;
        } else if (st === 'unknown') {
          html += `<div class="sc-result-row"><strong>Website:</strong> we couldn't load a website at this domain. That can mean a placeholder page or just a slow server, so check by hand before you reply.</div>`;
        } else if (st === 'live') {
          const fwd = data.site.host && data.site.host !== data.domain && data.site.host !== `www.${data.domain}` ? ` It forwards to ${escapeHtml(data.site.host)}.` : '';
          html += `<div class="sc-result-row"><strong>Website:</strong> a website loads at this domain.${fwd} That is a good sign, but anyone can put one up, so check the company name matches who you were told.</div>`;
        }
      }

      if (data.contactCount > 0) {
        const times = data.contactCount === 1 ? 'time' : 'times';
        html += `<div class="sc-result-row"><strong>PreCheckd contact history:</strong> we've contacted this account ${data.contactCount} ${times} in the past 90 days regarding a candidate report.</div>`;
      }

      const rep = data.reports || {};
      if (rep.reported) {
        const who = rep.people === 1 ? 'a person' : `${rep.people} people`;
        html += `<div class="sc-result-row"><strong>Reported to PreCheckd:</strong> <span class="sc-flag">${rep.confirmed ? 'reports about this address were reviewed and confirmed by our team' : `this address has been reported by ${who}`}</span>. Reports are not proof, but take care with links, attachments and requests for money or personal information.</div>`;
      }
      if (rep.domainReported) {
        html += `<div class="sc-result-row"><strong>Reported domain:</strong> <span class="sc-flag">${rep.domainPeople} people have reported emails from ${domain}</span>. Reports are not proof, but be careful.</div>`;
      }
      if (!rep.reported && !rep.domainReported) {
        html += `<div class="sc-result-row"><strong>Reported to PreCheckd:</strong> no reports on this address. That does not prove it is safe.</div>`;
      }


      html += `<div class="sc-result-row"><a href="/fraud?reported=${encodeURIComponent(data.email)}">Report this sender</a></div>`;

      const searchQuery = `"${data.email}" scam OR fraud`;
      const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(searchQuery)}`;
      const hasName = window.SenderLookup && window.SenderLookup.links(nameInput ? nameInput.value : '', data.domain, data.freeProvider).length;
      if (!hasName) html += `<a class="sc-search-link" href="${searchUrl}" target="_blank" rel="noopener noreferrer">Search the web for this email →</a>`;

      resultsBox.innerHTML = html;
      resultsBox.classList.add('visible');
    } catch (error) {
      resultsBox.innerHTML = '<p class="sc-error">Could not reach the checker service. Please try again.</p>';
      resultsBox.classList.add('visible');
    } finally {
      button.disabled = false;
      button.textContent = 'Check';
    }
  });
})();
