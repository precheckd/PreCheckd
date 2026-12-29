const { guessLevel } = require('../utils/educationLevel');

// A degree that came from a browser form must never bring its own verification. A degree that matches a saved one
// (school, degree, graduation date, level) keeps the SAVED verification; any other starts unverified.
const levelOf = (e) => e.level || guessLevel(e.degree) || '';
const keyOf = (e) => [e.schoolName, e.degree, e.graduationDate, levelOf(e)].map((x) => String(x || '').trim().toLowerCase()).join('|');

function guardSubmitted(submitted, saved) {
  const byKey = new Map((saved || []).map((e) => [keyOf(e), e]));
  return (Array.isArray(submitted) ? submitted : []).filter((e) => e && typeof e === 'object').map((e) => {
    const keep = byKey.get(keyOf(e));
    return {
      ...e,
      verified: keep ? Boolean(keep.verified) : false,
      verifiedAt: keep ? keep.verifiedAt || null : null,
      verifiedVia: keep ? keep.verifiedVia || null : null,
      enrollmentVerifiedAt: keep ? keep.enrollmentVerifiedAt || null : null,
    };
  });
}

module.exports = { guardSubmitted };
