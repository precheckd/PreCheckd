// Are there enough active recruiters for "Browse recruiters" and recruiter search to look good? (Kent, Dec 15: nothing on the
// site should look small or empty.) Below the minimum, candidates are pointed to "send your profile to a recruiter" instead.
// Minimum is RECRUITER_LIST_MIN (default 10). Cached for a minute so the header never costs a query per page view.
const Recruiter = require('../models/Recruiter');

const TTL_MS = 60 * 1000;
let cache = { at: 0, value: false };

function minimum() {
  const n = parseInt(process.env.RECRUITER_LIST_MIN, 10);
  return Number.isFinite(n) && n >= 0 ? n : 10;
}

async function enough({ now = Date.now(), force = false } = {}) {
  if (!force && now - cache.at < TTL_MS) return cache.value;
  let value = false;
  try {
    const count = await Recruiter.countDocuments({ isActive: true, isSuspended: { $ne: true } });
    value = count >= minimum();
  } catch (e) {
    console.error('[publicRecruiters] could not count recruiters:', e.message);
    value = false;
  }
  cache = { at: now, value };
  return value;
}

function resetCache() { cache = { at: 0, value: false }; }

module.exports = { enough, resetCache, minimum };
