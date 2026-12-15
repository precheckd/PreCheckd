// "Send your profile to a recruiter": a candidate invites a recruiter they know, sees who can see their profile, and can
// remove anyone or replace their invitation code. Rules and wording live in services/profileInvites.js.
const express = require('express');
const router = express.Router();
const Candidate = require('../models/Candidate');
const invites = require('../services/profileInvites');

router.use((req, res, next) => {
  if (!req.session.candidateId) return res.status(403).send('You must be logged in to view this page.');
  next();
});

async function loadOwnedCandidate(req, res) {
  const candidate = await Candidate.findOne({ slug: req.params.slug });
  if (!candidate) { res.status(404).send('Candidate not found.'); return null; }
  if (candidate._id.toString() !== req.session.candidateId) { res.status(403).send('You do not have permission to view this page.'); return null; }
  return candidate;
}

const show = async (res, candidate, extra = {}) => {
  const blocked = invites.sharingBlocked(candidate);
  // The code is only made once they can actually share; opening the page does not hand it out early.
  if (!blocked) await invites.ensureCode(candidate);
  return res.render('candidate-share', {
    title: 'Send your profile to a recruiter | PreCheckd', candidate, blocked, limits: invites.LIMITS,
    ...(await invites.forCandidate(candidate)), error: null, notice: '', form: {}, ...extra
  });
};

const NOTICES = { sent: 'Sent. We emailed them a link.', cancelled: 'Invitation cancelled.', removed: 'Removed. They can no longer see your profile or message you.', code: 'New code made. The old one no longer works for adding people.' };

// GET /candidate/:slug/share
router.get('/:slug/share', async (req, res) => {
  try {
    const candidate = await loadOwnedCandidate(req, res);
    if (!candidate) return;
    await show(res, candidate, { notice: NOTICES[req.query.done] || '', error: req.query.error ? String(req.query.error).slice(0, 200) : null });
  } catch (error) {
    console.error('Error loading share page:', error);
    res.status(500).send('Server error');
  }
});

// POST /candidate/:slug/share — invite someone
router.post('/:slug/share', async (req, res) => {
  try {
    const candidate = await loadOwnedCandidate(req, res);
    if (!candidate) return;
    const result = await invites.create(candidate, req.body || {});
    if (result.error) return await show(res.status(400), candidate, { error: result.error, form: req.body || {} });
    res.redirect(`/candidate/${candidate.slug}/share?done=sent`);
  } catch (error) {
    console.error('Error sending a profile invitation:', error);
    res.status(500).send('Server error');
  }
});

// POST /candidate/:slug/share/code — replace the invitation code
router.post('/:slug/share/code', async (req, res) => {
  try {
    const candidate = await loadOwnedCandidate(req, res);
    if (!candidate) return;
    if (invites.sharingBlocked(candidate)) return res.redirect(`/candidate/${candidate.slug}/share`);
    await invites.regenerateCode(candidate);
    res.redirect(`/candidate/${candidate.slug}/share?done=code`);
  } catch (error) {
    console.error('Error replacing the invitation code:', error);
    res.status(500).send('Server error');
  }
});

// POST /candidate/:slug/share/invites/:id/cancel | people/:id/remove
router.post('/:slug/share/:kind/:id/:action', async (req, res) => {
  try {
    const candidate = await loadOwnedCandidate(req, res);
    if (!candidate) return;
    const { kind, id, action } = req.params;
    if (!/^[0-9a-f]{24}$/i.test(id)) return res.status(404).send('Not found');
    let result;
    if (kind === 'invites' && action === 'cancel') result = await invites.cancel(candidate, id);
    else if (kind === 'people' && action === 'remove') result = await invites.removeAccess(candidate, id);
    else return res.status(404).send('Not found');
    if (result.error) return res.redirect(`/candidate/${candidate.slug}/share?error=${encodeURIComponent(result.error)}`);
    res.redirect(`/candidate/${candidate.slug}/share?done=${action === 'cancel' ? 'cancelled' : 'removed'}`);
  } catch (error) {
    console.error('Error updating a profile invitation:', error);
    res.status(500).send('Server error');
  }
});

module.exports = router;
