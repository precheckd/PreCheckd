// Extending a posting past its close date (Kent's rules, Dec 10 2026). Every posting runs 60 days. The first extension
// is automatic but needs a reason from this fixed list; any later one is reviewed by staff first. No vague reasons.
const EXTENSION_DAYS = 60;
const URGENT_MIN_DAYS = 7;
const URGENT_MAX_DAYS = 59;
const CHECKIN_DAYS_BEFORE = 10;       // the check-in email goes out this many days before a close date
const CHECKIN_MIN_WINDOW_DAYS = 20;   // postings open for fewer days than this get no check-in email

const EXTENSION_REASONS = [
  { code: 'still_screening', label: 'Still screening applicants' },
  { code: 'offer_declined', label: 'An offer was declined and the search continues' },
  { code: 'hard_to_fill', label: 'Hard-to-fill role, still interviewing' },
  { code: 'more_openings', label: 'Hiring more people than first planned' },
  { code: 'client_deciding', label: 'The hiring company is still deciding' },
  { code: 'other', label: 'Other (explain)' },
];

// Why staff said no. The recruiter is told this sentence, plainly and without blame.
const DENY_REASONS = [
  { code: 'no_activity', label: 'No applicant or screening activity', text: 'There has been no applicant or screening activity on this posting in the last 60 days.' },
  { code: 'other', label: 'Other (write the reason)', text: '' },
];

module.exports = { EXTENSION_DAYS, URGENT_MIN_DAYS, URGENT_MAX_DAYS, CHECKIN_DAYS_BEFORE, CHECKIN_MIN_WINDOW_DAYS, EXTENSION_REASONS, DENY_REASONS };
