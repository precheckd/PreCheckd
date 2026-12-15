// The one-time page a person opens from a reference-request email (src/services/referenceRequests.js). No login.
const express = require('express');
const router = express.Router();
const refs = require('../services/referenceRequests');
const Candidate = require('../models/Candidate');
const ReferenceRequest = require('../models/ReferenceRequest');

async function render(res, state, request, token, extra = {}) {
  let candidateName = 'a PreCheckd member';
  if (request) {
    const c = await Candidate.findById(request.candidateId).select('firstName lastName');
    if (c) candidateName = `${c.firstName || ''} ${c.lastName || ''}`.trim() || candidateName;
  }
  return res.render('reference-write', {
    pageTitle: 'Write a reference | PreCheckd', robotsMeta: 'noindex', state, token, candidateName,
    request: request || null, relationshipLabels: ReferenceRequest.RELATIONSHIP_LABELS, limits: refs.LIMITS, error: '', form: {}, ...extra
  });
}

router.get('/:token', async (req, res) => {
  try {
    const found = await refs.lookup(req.params.token);
    return render(found.state === 'invalid' ? res.status(404) : res, found.state, found.request, req.params.token);
  } catch (error) {
    console.error('Error loading reference page:', error);
    res.status(500).send('Server error');
  }
});

router.post('/:token', async (req, res) => {
  try {
    const result = await refs.write(req.params.token, req.body || {});
    if (result.state) return render(res.status(result.state === 'invalid' ? 404 : 200), result.state, null, req.params.token);
    if (result.error) return render(res.status(400), 'ask', result.request, req.params.token, { error: result.error, form: req.body || {} });
    return render(res, 'thanks', result.request, req.params.token);
  } catch (error) {
    console.error('Error saving reference:', error);
    res.status(500).send('Server error');
  }
});

// Stopping needs a button press, so a mail scanner opening the link cannot do it by accident.
router.get('/:token/stop', async (req, res) => {
  try {
    const found = await refs.lookup(req.params.token);
    if (found.state === 'invalid') return render(res.status(404), 'invalid', null, req.params.token);
    return render(res, 'stop_ask', found.request, req.params.token);
  } catch (error) {
    console.error('Error loading stop page:', error);
    res.status(500).send('Server error');
  }
});

router.post('/:token/stop', async (req, res) => {
  try {
    const r = await refs.decline(req.params.token);
    if (!r) return render(res.status(404), 'invalid', null, req.params.token);
    return render(res, 'stopped', null, req.params.token);
  } catch (error) {
    console.error('Error stopping reference requests:', error);
    res.status(500).send('Server error');
  }
});

router.post('/:token/retract', async (req, res) => {
  try {
    const r = await refs.retract(req.params.token);
    if (!r) return render(res.status(404), 'invalid', null, req.params.token);
    return render(res, 'retracted', null, req.params.token);
  } catch (error) {
    console.error('Error retracting reference:', error);
    res.status(500).send('Server error');
  }
});

module.exports = router;
