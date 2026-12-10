// Tagged links: precheckd.com/demo/<tag> (or /go/<tag>) counts the visit and sends the visitor to the demo site.
// precheckd.com/demo with no tag just sends them there.
const express = require('express');
const sources = require('../services/sources');

const router = express.Router();

router.get('/', (req, res) => res.redirect(302, `${sources.demoUrl()}/demo`));

// precheckd.com/go/book?from=bar : counts the click as `book-<from>` (once per visitor and place), then sends the visitor
// to the Calendly page. The demo site's buttons point here so the clicks land in the real database.
router.get('/book', async (req, res) => {
  const from = sources.clean(req.query.from) || 'link';
  const tag = sources.clean(`book-${from}`);
  if (tag && !sources.isBot(req)) {
    try {
      const seen = (req.session.booked = req.session.booked || {});
      if (!seen[tag]) { seen[tag] = true; await sources.record(tag, 'book'); }
    } catch (err) { console.error('Booking click tracking failed:', err.message); }
  }
  res.redirect(302, sources.bookingUrl());
});

// precheckd.com/go/feature?from=menu : the "Suggest a feature" buttons for signed-in members. Counted as `feature-<from>`
// (once per visitor and place, in the Booking clicks column), then sent to the feature-call Calendly page.
router.get('/feature', async (req, res) => {
  const tag = sources.clean(`feature-${sources.clean(req.query.from) || 'link'}`);
  if (tag && !sources.isBot(req)) {
    try {
      const seen = (req.session.booked = req.session.booked || {});
      if (!seen[tag]) { seen[tag] = true; await sources.record(tag, 'book'); }
    } catch (err) { console.error('Feature click tracking failed:', err.message); }
  }
  res.redirect(302, sources.featureUrl());
});

router.get('/:src', async (req, res) => {
  const tag = sources.clean(req.params.src);
  if (tag && !sources.isBot(req)) {
    try {
      if (req.session && req.session.src !== tag) { req.session.src = tag; await sources.record(tag, 'demo'); }
    } catch (err) { console.error('Source tracking failed:', err.message); }
  }
  res.redirect(302, `${sources.demoUrl()}/demo`);
});

module.exports = router;
