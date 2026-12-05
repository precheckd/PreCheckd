(function () {
  const signupForm = document.getElementById('signup-form');
  const phoneForm = document.getElementById('phone-form');
  const checkoutButton = document.getElementById('checkout-button');
  const errorEl = document.getElementById('form-error');

  // Keep this list in sync with src/utils/blockedEmailDomains.js on the server
  const BLOCKED_EMAIL_DOMAINS = [
    'gmail.com',
    'yahoo.com',
    'outlook.com',
    'hotmail.com',
    'live.com',
    'aol.com',
    'icloud.com',
    'me.com',
    'msn.com',
    'protonmail.com',
    'proton.me',
    'mail.com',
    'gmx.com',
    'yandex.com',
    'zoho.com',
    'inbox.com'
  ];

  let recruiterId = null;
  let stripeSessionId = null;
  let stripeClientSecret = null;
  let stripe = null;

  function showStep(id) {
    document.querySelectorAll('.form-step').forEach((el) => el.classList.add('hidden'));
    document.getElementById(id).classList.remove('hidden');
  }

  function showError(message) {
    errorEl.textContent = message;
    errorEl.classList.remove('hidden');
  }

  function hideError() {
    errorEl.classList.add('hidden');
  }

  function isBlockedEmailDomain(email) {
    const domain = (email.split('@')[1] || '').trim().toLowerCase();
    return BLOCKED_EMAIL_DOMAINS.includes(domain);
  }

  async function postJson(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error((data.error || (data.errors && data.errors[0].msg)) || 'Something went wrong');
    }
    return data;
  }

  function initStripe() {
    if (!stripe) {
      stripe = Stripe('pk_live_E1pK6AiEqLaRjlb8MhJ0ixud8p6sH8Dkqwu4a0L7PqJ9oO0rK');
    }
  }

  // Runs the 5-item checklist animation in sequence, each with its own
  // duration so it feels like real, uneven backend work rather than a
  // uniform pretty animation. Purely cosmetic — resolves once every
  // item has visually completed.
  function runVerifyingAnimation() {
    const items = document.querySelectorAll('#step-verifying .verify-item');
    // One duration per step, in order — tweak freely.
    const durations = [1400, 2200, 1100, 1900, 1600];

    return new Promise((resolve) => {
      let i = 0;
      function next() {
        if (i > 0) {
          items[i - 1].classList.remove('active');
          items[i - 1].classList.add('done');
        }
        if (i >= items.length) {
          resolve();
          return;
        }
        const bar = items[i].querySelector('.verify-bar-fill');
        bar.style.animationDuration = `${durations[i]}ms`;
        items[i].classList.add('active');
        const wait = durations[i];
        i++;
        setTimeout(next, wait);
      }
      next();
    });
  }

  function resetVerifyingAnimation() {
    document.querySelectorAll('#step-verifying .verify-item').forEach((el) => {
      el.classList.remove('active', 'done');
    });
  }

  signupForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideError();

    const formData = Object.fromEntries(new FormData(signupForm).entries());

    if (isBlockedEmailDomain(formData.email)) {
      showError('Please use your company email address. Personal email providers (Gmail, Yahoo, Outlook, etc.) are not accepted for recruiter accounts.');
      return;
    }

    resetVerifyingAnimation();
    showStep('step-verifying');

    const animationDone = runVerifyingAnimation();
    const signupDone = postJson('/api/founding-recruiter/signup', formData);

    try {
      const [, response] = await Promise.all([animationDone, signupDone]);
      recruiterId = response.recruiterId;
      showStep('step-phone');
      startPhoneHelp();
    } catch (err) {
      showStep('step-signup');
      showError(err.message);
    }
  });

  // After 30 seconds without a text: Resend code and Skip for now (the phone can be verified later from the profile).
  function startPhoneHelp() {
    window.startPhoneStepHelp({
      resendUrl: '/api/founding-recruiter/resend-code',
      onSkip: async () => {
        const result = await postJson('/api/founding-recruiter/skip-phone', {});
        if (result && result.paymentRequired) {
          window.location.href = '/billing?needed=1&signup=1';
          return;
        }
        showStep('step-payment');
        await prepareIdentitySession();
      },
    });
  }

  phoneForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideError();
    try {
      const code = new FormData(phoneForm).get('code');
      const phoneResult = await postJson('/api/founding-recruiter/verify-phone', { code });
      if (phoneResult && phoneResult.paymentRequired) {
        // Billing is on: pick a plan and pay first; the plan page brings them back here for the ID check.
        window.location.href = '/billing?needed=1&signup=1';
        return;
      }
      showStep('step-payment');
      await prepareIdentitySession();
    } catch (err) {
      showError(err.message);
    }
  });

  async function prepareIdentitySession() {
    try {
      initStripe();
      const sessionResponse = await postJson('/api/founding-recruiter/create-identity-session', {});
      stripeSessionId = sessionResponse.sessionId;
      stripeClientSecret = sessionResponse.clientSecret;
    } catch (err) {
      showError(err.message);
    }
  }

  checkoutButton.addEventListener('click', async () => {
    if (!stripeClientSecret) {
      showError('Verification session not ready. Please refresh and try again.');
      return;
    }

    hideError();
    checkoutButton.disabled = true;
    checkoutButton.textContent = 'Opening verification...';

    try {
      const result = await stripe.verifyIdentity(stripeClientSecret);

      checkoutButton.disabled = false;
      checkoutButton.textContent = 'Complete verification';

      if (result.error) {
        showError(result.error.message || 'Verification was not completed.');
        return;
      }

      // Verification modal closed successfully; confirm status with backend
      const response = await postJson('/api/founding-recruiter/verify-identity-session', {
        sessionId: stripeSessionId,
      });

      if (response.success) {
        window.location.href = `/recruiter/${response.recruiter.slug}`;
      } else {
        showError(response.message || 'Verification is still processing. Please check back shortly.');
      }
    } catch (err) {
      checkoutButton.disabled = false;
      checkoutButton.textContent = 'Complete verification';
      showError(err.message || 'An error occurred during verification');
    }
  });

  // Back from paying: go straight to the identity step.
  if (new URLSearchParams(window.location.search).get('step') === 'identity') {
    showStep('step-payment');
    prepareIdentitySession();
  }
})();