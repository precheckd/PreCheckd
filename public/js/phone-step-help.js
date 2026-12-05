// The text-code step of both signups: after 30 seconds, offer "Resend code" and "Skip for now".
// Usage: window.startPhoneStepHelp({ resendUrl, onSkip }). Safe to call again (it restarts the timer).
(function () {
  var timer = null;
  window.startPhoneStepHelp = function (opts) {
    var box = document.getElementById('phone-help');
    var resend = document.getElementById('phone-resend');
    var skip = document.getElementById('phone-skip');
    var msg = document.getElementById('phone-help-msg');
    if (!box || !resend || !skip) return;
    function say(t, ok) { msg.textContent = t; msg.style.color = ok ? '#4ADE80' : '#F87171'; }
    function post(url) {
      return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || d.message || 'Something went wrong.'); return d; }); });
    }
    clearTimeout(timer);
    box.classList.add('hidden');
    timer = setTimeout(function () { box.classList.remove('hidden'); }, 30000);
    resend.onclick = function () {
      resend.disabled = true; say('Sending...', true);
      post(opts.resendUrl).then(function () {
        say('New code sent. The old one no longer works.', true);
        setTimeout(function () { resend.disabled = false; }, 30000);
      }).catch(function (e) { say(e.message, false); resend.disabled = false; });
    };
    skip.onclick = function () {
      skip.disabled = true;
      Promise.resolve(opts.onSkip()).catch(function (e) { say(e.message || 'Something went wrong.', false); skip.disabled = false; });
    };
  };
})();
