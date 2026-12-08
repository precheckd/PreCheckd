// "Has anyone reported this sender?" One shared answer for the public email
// checker and for incoming candidate mail.
//
// Rules, kept deliberately careful because a report is a claim, not a finding:
//  - We count DISTINCT PEOPLE (reporter emails), never raw reports, so one
//    person filing five times is still one person.
//  - A sender shows as "reported" at 2 or more people, or at once if staff
//    marked a report confirmed. Dismissed reports never count.
//  - A whole domain only shows (3 or more people) for company domains. Free
//    mail providers (gmail and so on) are never judged as a domain.
//  - Only the last 12 months count; nothing here ever names a reporter.
//  - A lookup failure never blocks mail or the checker: it just returns "none".
const FraudReport = require('../models/FraudReport');
const { isBlockedEmailDomain } = require('../utils/blockedEmailDomains');

const EMAIL_THRESHOLD = 2;
const DOMAIN_THRESHOLD = 3;
const WINDOW_MS = 365 * 24 * 60 * 60 * 1000;

const NONE = { people: 0, domainPeople: 0, confirmed: false, reported: false, domainReported: false };

function distinctPeople(rows, ignoreEmail) {
  const set = new Set();
  rows.forEach((r) => {
    const who = String(r.reporterEmail || '').trim().toLowerCase();
    if (who && who !== ignoreEmail) set.add(who);
  });
  return set.size;
}

async function lookup(email, now = Date.now()) {
  try {
    const address = String(email || '').trim().toLowerCase();
    const domain = address.split('@')[1];
    if (!address || !domain) return { ...NONE };
    const since = new Date(now - WINDOW_MS);
    const live = { status: { $ne: 'dismissed' }, createdAt: { $gte: since } };

    const exact = await FraudReport.find({ ...live, reportedEmail: address }).select('reporterEmail status').lean();
    const people = distinctPeople(exact, address);
    const confirmed = exact.some((r) => r.status === 'confirmed');

    let domainPeople = 0;
    if (!isBlockedEmailDomain(address)) {
      const wide = await FraudReport.find({ ...live, reportedDomain: domain }).select('reporterEmail').lean();
      domainPeople = distinctPeople(wide, address);
    }
    return {
      people,
      domainPeople,
      confirmed,
      reported: people >= EMAIL_THRESHOLD || confirmed,
      domainReported: domainPeople >= DOMAIN_THRESHOLD,
    };
  } catch (error) {
    console.error('Sender report lookup failed:', error.message);
    return { ...NONE };
  }
}

module.exports = { lookup, EMAIL_THRESHOLD, DOMAIN_THRESHOLD, WINDOW_MS };
