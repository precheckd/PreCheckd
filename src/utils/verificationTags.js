// The words shown next to a job, degree or certification so a recruiter can tell what was checked, how and when.
// One place, so the full profile, the search preview and the candidate's own page can never say different things.
//
// verifiedVia on an entry says how staff confirmed it: 'source' (the employer or school itself) or 'documents'
// (the candidate's paperwork only, which is weaker and always says so). Entries verified before this was recorded
// have none and simply say "Verified".
const VIA = ['source', 'documents'];

function monthLabel(date) {
  const d = date ? new Date(date) : null;
  if (!d || Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'America/New_York' });
}

const tag = (kind, text, date) => ({ kind, text: date ? `${text}, ${date}` : text });

// kind 'ok' gets the green check, 'none' does not.
function entryTag(entry, source) {
  if (entry && entry.verified) {
    const text = entry.verifiedVia === 'source' ? `Verified with ${source}` : entry.verifiedVia === 'documents' ? 'Verified by documents' : 'Verified';
    return tag('ok', text, monthLabel(entry.verifiedAt));
  }
  return tag('none', 'Not verified yet');
}

const jobTag = (job) => entryTag(job, 'employer');

// A confirmed enrollment is not a verified degree: verified stays false, so nothing that asks for a degree counts it.
function educationTag(edu) {
  if (edu && !edu.verified && edu.enrollmentVerifiedAt) return tag('ok', 'Enrollment verified, degree in progress', monthLabel(edu.enrollmentVerifiedAt));
  return entryTag(edu, 'school');
}

// No date: for a Credly badge the saved date is the day it was issued, not the day we checked it.
const certTag = (cert) => (cert && cert.verified ? tag('ok', 'Verified') : tag('none', 'Not verified yet'));

module.exports = { VIA, jobTag, educationTag, certTag, monthLabel };
