// The hired candidate answers "did you get this job?" from the link in their email or bell (no login needed). A "yes" is
// the candidate's half of a confirmed hire and gives the 6 free months (services/hireGift.js); the page then offers to
// share the news. Sharing is by explicit click only, and never names the company unless the candidate picks that on
// their share page.
const express = require('express');
const router = express.Router();
const hireGift = require('../services/hireGift');
const ach = require('../services/achievements');
const Candidate = require('../models/Candidate');

const GIFT_REASON_TEXT = {
  already_gifted: 'You have already had your free months once, so there are none this time.',
  stripe_error: 'We could not add the free months just now. We have been told and will fix it, and you will hear from us.',
};

async function shareContext(token, answeredYes) {
  const { hire } = await hireGift.lookup(token);
  if (!hire || (answeredYes && hire.candidateAnswer !== 'yes')) return null;
  const candidate = await Candidate.findById(hire.candidateId);
  if (!candidate) return null;
  return { hire, candidate, appId: String(hire.applicationId) };
}

function view(res, state, data = {}) {
  return res.render('hire-ack', { pageTitle: 'Confirm your new job | PreCheckd', robotsMeta: 'noindex', state, giftReasonText: GIFT_REASON_TEXT, ...data });
}

async function render(res, token, r) {
  if (!r.found) return view(res.status(404), 'invalid');
  if (r.status === 'expired') return view(res, 'expired', { info: r });
  if (r.needsAnswer) return view(res, 'ask', { info: r, token, giftOffered: r.giftOffered });
  if (r.status === 'no') return view(res, 'no', { info: r });
  const ctx = await shareContext(token, true);
  const share = ctx ? { slug: ctx.candidate.slug, appId: ctx.appId } : null;
  return view(res, 'yes', { info: r, token, share, gift: r.gift, endsAt: r.endsAt || null });
}

router.get('/:token', async (req, res) => {
  try {
    const r = await hireGift.answer(req.params.token, null);
    if (r.already) {
      // They already answered: show the result again (the end date is on their membership page).
      const ctx = r.status === 'yes' ? await shareContext(req.params.token, true) : null;
      if (r.status === 'yes') return view(res, 'yes', { info: r, token: req.params.token, share: ctx ? { slug: ctx.candidate.slug, appId: ctx.appId } : null, gift: r.gift, endsAt: null, again: true });
      return view(res, 'no', { info: r });
    }
    await render(res, req.params.token, r);
  } catch (e) {
    console.error('Error loading hire acknowledgement:', e);
    res.status(500).send('Server error');
  }
});

router.post('/:token', async (req, res) => {
  try {
    const r = await hireGift.answer(req.params.token, String(req.body.answer || ''));
    if (r.already) return res.redirect(303, `/hire-ack/${req.params.token}`);
    await render(res, req.params.token, r);
  } catch (e) {
    console.error('Error saving hire acknowledgement:', e);
    res.status(500).send('Server error');
  }
});

// One click on "Share on LinkedIn" (or X, Facebook, copy): turns the announcement on without the company name, then
// opens the other site's own share window. Settings the candidate already chose on their share page are kept.
router.post('/:token/share', async (req, res) => {
  try {
    const ctx = await shareContext(req.params.token, true);
    if (!ctx) return res.status(404).send('Not found');
    const { candidate, appId } = ctx;
    let v = ach.hireView(candidate, appId);
    if (!v) {
      await ach.setHireShare(candidate, appId, { on: true, includeCompany: false, company: '', hashtag: '' });
      v = ach.hireView(candidate, appId);
    }
    const url = ach.hireUrlFor(candidate, appId);
    const links = ach.hireShareLinks(v, url);
    const platform = String(req.body.platform || req.query.platform || '');
    if (platform === 'copy') return res.json({ text: `${links.text}\n${links.copy}` });
    if (!['linkedin', 'x', 'facebook'].includes(platform)) return res.status(400).send('Choose a place to share.');
    res.redirect(303, links[platform]);
  } catch (e) {
    console.error('Error sharing the hire news:', e);
    res.status(500).send('Server error');
  }
});

module.exports = router;
