// The free "viewer" recruiter tier. A recruiter a candidate invited gets a free, lifetime account that can only see the
// candidates who invited them and message them. Paying (a real membership) lifts the limits and the account becomes a normal one.
const membership = require('./membership');
const billingConfig = require('../config/billing');

const isViewerTier = (recruiter) => Boolean(recruiter && recruiter.accountTier === 'viewer');

// A paid membership (or its grace period). Billing being switched off never counts: a viewer stays a viewer.
function hasPaid(recruiter) {
  if (!billingConfig.enabled()) return false;
  const s = membership.state(recruiter).status;
  return s === 'active' || s === 'grace';
}

// True while the viewer limits apply.
const isLimited = (recruiter) => isViewerTier(recruiter) && !hasPaid(recruiter);

// A viewer who has paid becomes a standard recruiter (the ID check and the rest of setup still follow, as for anyone).
async function upgradeIfPaid(recruiter) {
  if (!isViewerTier(recruiter) || !hasPaid(recruiter)) return false;
  recruiter.accountTier = 'standard';
  await require('../models/Recruiter').updateOne({ _id: recruiter._id }, { $set: { accountTier: 'standard' } });
  return true;
}

module.exports = { isViewerTier, hasPaid, isLimited, upgradeIfPaid };
