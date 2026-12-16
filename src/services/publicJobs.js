// Is there at least one job a visitor could open on /jobs? Drives whether the "Jobs" button shows (Kent, Dec 15: no jobs, no button).
// Same rule as the /jobs page, cached for a minute so the header never costs a query per page view.
const JobPosting = require('../models/JobPosting');
const membership = require('./membership');

const TTL_MS = 60 * 1000;
let cache = { at: 0, value: false };

async function hasAny({ now = Date.now(), force = false } = {}) {
  if (!force && now - cache.at < TTL_MS) return cache.value;
  let value = false;
  try {
    const pub = require('./publicJob');
    const open = (await JobPosting.find({ status: 'open' })).filter((p) => pub.isOpenNow(p, now));
    value = (await membership.visiblePostings(open)).length > 0;
  } catch (e) {
    console.error('[publicJobs] could not check open jobs:', e.message);
    value = false;
  }
  cache = { at: now, value };
  return value;
}

function resetCache() { cache = { at: 0, value: false }; }

module.exports = { hasAny, resetCache };
