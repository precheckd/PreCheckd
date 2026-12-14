// Who may have their profile verified by staff. Somebody who has not finished signing up has not proved they are a
// real person, so nobody works on their entries and no employer or school is contacted on their behalf.
//
// READY means all five: email confirmed, phone confirmed, ID checked, a membership (a free year or a paid plan,
// including the short grace period after a failed payment) and the signed release that lets us contact employers
// and schools. Everything that starts or closes a verification, by hand or automatically, checks this one rule.
const MEMBER_STATUSES = ['active', 'past_due'];

const hasMembership = (billing) => Boolean(billing && MEMBER_STATUSES.includes(billing.status));

// Pure. Returns { ready, missing } where missing lists what is still undone, in the order a person does it.
function isReady(candidate) {
  const c = candidate || {};
  const missing = [];
  if (!c.emailVerifiedAt) missing.push('email');
  if (!c.isPhoneVerified) missing.push('phone');
  if (!c.isIdentityVerified) missing.push('ID check');
  if (!hasMembership(c.billing)) missing.push('membership');
  if (!(c.releaseAuthorization && c.releaseAuthorization.acceptedAt)) missing.push('signed release');
  return { ready: missing.length === 0, missing };
}

// The same rule as a MongoDB filter, for lists and counts.
function readyFilter() {
  return {
    emailVerifiedAt: { $ne: null },
    isPhoneVerified: true,
    isIdentityVerified: true,
    'billing.status': { $in: MEMBER_STATUSES },
    'releaseAuthorization.acceptedAt': { $ne: null },
  };
}

// The year an entry ended, from the dates text on a case or entry ("2014-01 to 2016-05", "Jun 2019 to present").
// 'present' (or no end at all) counts as this year. Pure. Returns a number, or null when no year can be found.
function endYear(dates, now = new Date()) {
  const text = String(dates || '');
  if (/present|current|now/i.test(text)) return new Date(now).getFullYear();
  const years = text.match(/\b(19|20)\d{2}\b/g);
  return years && years.length ? Number(years[years.length - 1]) : null;
}

// "ended 2016 (10 years ago)" for the staff queue, so an old job is easy to spot and close. Pure.
function ageLabel(dates, now = new Date()) {
  const y = endYear(dates, now);
  if (y === null) return '';
  const now_ = new Date(now).getFullYear();
  if (/present|current|now/i.test(String(dates || ''))) return 'current job';
  const ago = now_ - y;
  return ago <= 0 ? `ended ${y}` : `ended ${y} (${ago} year${ago === 1 ? '' : 's'} ago)`;
}

module.exports = { isReady, readyFilter, hasMembership, endYear, ageLabel, MEMBER_STATUSES };
