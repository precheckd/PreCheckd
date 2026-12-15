// "Ask for a reference": a candidate asks anyone they have worked with to write one, and sees where each request stands.
// Rules and wording live in services/referenceRequests.js.
const express = require('express');
const router = express.Router();
const Candidate = require('../models/Candidate');
const ReferenceRequest = require('../models/ReferenceRequest');
const refs = require('../services/referenceRequests');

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

const show = async (res, candidate, extra = {}) => res.render('candidate-references', {
  title: 'Ask for a reference | PreCheckd', candidate, requests: await refs.forCandidate(candidate._id),
  relationshipLabels: ReferenceRequest.RELATIONSHIP_LABELS, limits: refs.LIMITS, error: null, notice: '', form: {}, ...extra
});

// GET /candidate/:slug/references
router.get('/:slug/references', async (req, res) => {
  try {
    const candidate = await loadOwnedCandidate(req, res);
    if (!candidate) return;
    const notices = { sent: 'Sent. We emailed them a link.', reminded: 'Reminder sent.', cancelled: 'Request cancelled.' };
    await show(res, candidate, { notice: notices[req.query.done] || '', error: req.query.error ? String(req.query.error).slice(0, 200) : null });
  } catch (error) {
    console.error('Error loading references page:', error);
    res.status(500).send('Server error');
  }
});

// POST /candidate/:slug/references — ask someone
router.post('/:slug/references', async (req, res) => {
  try {
    const candidate = await loadOwnedCandidate(req, res);
    if (!candidate) return;
    const result = await refs.create(candidate, req.body || {});
    if (result.error) return await show(res.status(400), candidate, { error: result.error, form: req.body || {} });
    res.redirect(`/candidate/${candidate.slug}/references?done=sent`);
  } catch (error) {
    console.error('Error requesting a reference:', error);
    res.status(500).send('Server error');
  }
});

// POST /candidate/:slug/references/requests/:id/remind | cancel
router.post('/:slug/references/requests/:id/:action', async (req, res) => {
  try {
    const candidate = await loadOwnedCandidate(req, res);
    if (!candidate) return;
    if (!/^[0-9a-f]{24}$/i.test(req.params.id) || !['remind', 'cancel'].includes(req.params.action)) return res.status(404).send('Not found');
    const result = req.params.action === 'remind' ? await refs.remind(candidate, req.params.id) : await refs.cancel(candidate, req.params.id);
    if (result.error) return res.redirect(`/candidate/${candidate.slug}/references?error=${encodeURIComponent(result.error)}`);
    res.redirect(`/candidate/${candidate.slug}/references?done=${req.params.action === 'remind' ? 'reminded' : 'cancelled'}`);
  } catch (error) {
    console.error('Error updating a reference request:', error);
    res.status(500).send('Server error');
  }
});

module.exports = router;
