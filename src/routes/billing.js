// Recruiter billing page: pick a plan, see status, manage the card or cancel in Stripe's portal.
const express = require('express');
const router = express.Router();
const stripe = require('../config/stripe');
const Recruiter = require('../models/Recruiter');
const billingConfig = require('../config/billing');
const membership = require('../services/membership');
const recruiterBilling = require('../services/recruiterBilling');
const plans = require('../services/billingPlans');
const addons = require('../services/recruiterAddons');
const recruiterCredits = require('../services/recruiterCredits');
const JobPosting = require('../models/JobPosting');
const publicJob = require('../services/publicJob');
const testRequests = require('../services/testRequests');
const invites = require('../services/foundingInvites');
const freeYear = require('../services/freeYear');

const base = () => process.env.APP_BASE_URL || 'https://precheckd.com';

async function loadRecruiter(req, res) {
  if (!req.session.recruiterId) { res.redirect('/login'); return null; }
  const r = await Recruiter.findById(req.session.recruiterId);
  if (!r) { res.redirect('/login'); return null; }
  return r;
}

const money = (c) => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: c % 100 ? 2 : 0 });

async function addonView(recruiter) {
  const slots = recruiter.billing.slots || {};
  const live = slots.status === 'active' || slots.status === 'past_due';
  const credits = await testRequests.credits(recruiter);
  const extra = live ? Number(slots.quantity) || 0 : 0;
  return {
    // How many postings can be open now, and which tier that is (null = an old per-slot subscription, test accounts only).
    limit: plans.BASE_OPEN_POSTINGS + extra,
    tier: !live || !extra ? plans.BASE_OPEN_POSTINGS : (slots.tier || null),
    interval: live ? slots.interval || null : null,
    endsOn: live && slots.cancelAtPeriodEnd ? slots.currentPeriodEnd : null,
    tiers: plans.SLOT_TIERS.map((t) => ({ tier: t.tier, monthly: money(plans.PLANS[t.month].cents), yearly: money(plans.PLANS[t.year].cents) })),
    credits, request: await recruiterCredits.summary(recruiter), maxRequest: recruiterCredits.MAX_REQUEST,
  };
}

async function openCount(recruiter) {
  return (await JobPosting.find({ recruiterId: recruiter._id, status: 'open' })).filter((p) => publicJob.isOpenNow(p)).length;
}

// The price ladder shown on the page: every step still open, with spots left. A step that has filled is not shown.
async function ladderView() {
  const taken = await recruiterBilling.waveCounts();
  return plans.WAVES.map((w) => ({ wave: w.wave, label: w.label, locked: w.locked, price: money(plans.waveCents(w)),
    left: Math.max(0, w.size - (Number(taken[w.wave]) || 0)), size: w.size })).filter((w) => w.left > 0);
}

router.get('/', async (req, res) => {
  try {
    const recruiter = await loadRecruiter(req, res);
    if (!recruiter) return;
    const st = await recruiterBilling.status();
    const state = membership.state(recruiter);
    // A personal invite held for this visit (from the join link or typed in): the free founding year, if a spot is left.
    let invite = null;
    if (state.status !== 'active' && !recruiterBilling.hadFounding(recruiter) && req.session.inviteCode) {
      const usable = await invites.findUsable(req.session.inviteCode);
      const inv = usable ? await recruiterBilling.status(new Date(), { invite: true }) : null;
      if (usable && inv && inv.freeDays) invite = { code: usable.code, spotsLeft: inv.spotsLeft };
      else delete req.session.inviteCode;
    }
    res.render('billing', {
      invite, freeYear: await freeYear.progress(recruiter),
      pageTitle: 'Membership | PreCheckd',
      enabled: billingConfig.enabled(),
      state, billing: recruiter.billing,
      graceDays: membership.graceDaysLeft(recruiter),
      needed: req.query.needed === '1', canceled: req.query.canceled === '1', paid: req.query.paid === '1', error: req.query.error || '',
      wave: st, ladder: await ladderView(), hadFounding: recruiterBilling.hadFounding(recruiter),
      monthly: money(plans.PLANS.recruiter_monthly.cents), annual: money(plans.PLANS.recruiter_annual.cents), foundingPrice: money(st.priceCents),
      limit: membership.openLimit(recruiter),
      addons: await addonView(recruiter),
      notice: req.query.notice || '',
    });
  } catch (e) {
    console.error('Error loading billing page:', e);
    res.status(500).send('Server error');
  }
});

// POST /billing/checkout  interval=monthly|annual
router.post('/checkout', async (req, res) => {
  try {
    const recruiter = await loadRecruiter(req, res);
    if (!recruiter) return;
    if (!billingConfig.enabled()) return res.redirect('/billing');
    // The free founding year is used only when the page's invite button was pressed and the code is still good.
    const invite = req.body.invite === '1' && req.session.inviteCode ? await invites.findUsable(req.session.inviteCode) : null;
    if (req.body.invite === '1' && !invite) return res.redirect('/billing?error=invite');
    const out = await recruiterBilling.startCheckout({
      stripe, recruiter, interval: String(req.body.interval || ''), baseUrl: base(), invite,
      successPath: '/billing/return', cancelPath: '/billing?canceled=1',
    });
    res.redirect(303, out.url);
  } catch (e) {
    if (e.code === 'already_active') return res.redirect('/billing');
    if (e.code === 'bad_interval') return res.redirect('/billing?error=interval');
    if (e.code === 'invite_full') return res.redirect('/billing?error=invite_full');
    console.error('Error starting checkout:', e);
    res.redirect('/billing?error=checkout');
  }
});

// GET /billing/return?session_id=... — back from Stripe Checkout
router.get('/return', async (req, res) => {
  try {
    const recruiter = await loadRecruiter(req, res);
    if (!recruiter) return;
    const sid = String(req.query.session_id || '');
    if (sid) await recruiterBilling.confirmReturn({ stripe, recruiter, sessionId: sid });
    if (membership.isMember(recruiter)) delete req.session.inviteCode;
    // Brand-new recruiters still owe the ID check; send them back to it.
    if (!recruiter.isIdentityVerified && membership.isMember(recruiter)) return res.redirect('/founding-recruiter?step=identity');
    res.redirect('/billing?paid=1');
  } catch (e) {
    console.error('Error confirming payment:', e.message);
    res.redirect('/billing?paid=1');
  }
});

// POST /billing/invite  code=... — someone typed an invite code they were given
router.post('/invite', async (req, res) => {
  try {
    const recruiter = await loadRecruiter(req, res);
    if (!recruiter) return;
    const invite = await invites.findUsable(req.body.code);
    if (!invite) return res.redirect('/billing?error=invite');
    req.session.inviteCode = invite.code;
    res.redirect('/billing');
  } catch (e) {
    console.error('Error checking invite code:', e);
    res.redirect('/billing?error=invite');
  }
});

// POST /billing/portal — Stripe's page for the card, invoices and cancelling
router.post('/portal', async (req, res) => {
  try {
    const recruiter = await loadRecruiter(req, res);
    if (!recruiter) return;
    const url = await recruiterBilling.portalUrl({ stripe, recruiter, returnUrl: `${base()}/billing` });
    res.redirect(303, url);
  } catch (e) {
    console.error('Error opening billing portal:', e.message);
    res.redirect('/billing?error=portal');
  }
});

// POST /billing/slots  tier=5|10|25, interval=month|year — choose how many postings can be open at once
router.post('/slots', async (req, res) => {
  try {
    const recruiter = await loadRecruiter(req, res);
    if (!recruiter) return;
    if (!billingConfig.enabled()) return res.redirect('/billing');
    const out = await addons.setTier({ stripe, recruiter, tier: req.body.tier, interval: req.body.interval, openCount: await openCount(recruiter), baseUrl: base() });
    if (out.url) return res.redirect(303, out.url);
    res.redirect('/billing?notice=slots');
  } catch (e) {
    if (['not_member', 'bad_quantity', 'in_use'].includes(e.code)) return res.redirect('/billing?notice=' + e.code);
    console.error('Error changing posting tier:', e);
    res.redirect('/billing?error=checkout');
  }
});

// POST /billing/credit-request  amount, reason — ask for more job-title test credits (staff grant them by hand)
router.post('/credit-request', async (req, res) => {
  try {
    const recruiter = await loadRecruiter(req, res);
    if (!recruiter) return;
    await recruiterCredits.requestMore(recruiter, req.body.amount, req.body.reason);
    res.redirect('/billing?notice=credit_requested#credits');
  } catch (e) {
    if (['bad_amount', 'no_reason', 'open'].includes(e.code)) return res.redirect('/billing?notice=credit_' + e.code + '#credits');
    console.error('Error saving credit request:', e);
    res.redirect('/billing?error=checkout');
  }
});

// GET /billing/addon-return?session_id=... — back from Checkout for slots or packs
router.get('/addon-return', async (req, res) => {
  try {
    const recruiter = await loadRecruiter(req, res);
    if (!recruiter) return;
    const sid = String(req.query.session_id || '');
    const out = sid ? await addons.confirmReturn({ stripe, recruiter, sessionId: sid }) : { kind: '' };
    res.redirect('/billing?notice=' + (out.kind === 'credit_pack' ? 'packs_done' : 'slots'));
  } catch (e) {
    console.error('Error confirming add-on payment:', e.message);
    res.redirect('/billing');
  }
});

module.exports = router;
