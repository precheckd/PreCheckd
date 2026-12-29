// Opens a verification case for every unverified job and school of a candidate who has finished signing up (see
// verificationReady.js), so nobody on staff has to start them one by one. Staff then work the exceptions in the queue:
// a case with no contact email, a call due, a reply, an old job to close.
//
// Rules, all of them on purpose:
//  - only READY candidates (email, phone, ID, membership and the signed release)
//  - never an entry the candidate marked "do not contact", never one already verified
//  - never an entry that has EVER had a case, open or closed, so a case staff closed as too old is not reopened
//  - staff test accounts (the same ignore list as the New members panel) are left alone
//  - only accounts created on or after AUTO_CASES_SINCE (default: the day the doors opened), so older test accounts
//    with made-up employers can never send mail
//  - newest jobs first, and a few people per run so a burst of signups cannot flood employers or the mail provider
//  - AUTO_CASES=off turns it off entirely
// Whatever contact the case starts with (the candidate's own manager contact, or a school's directory address) is used
// as is; guessed school addresses still wait a business day for staff, exactly as for a hand-started case.
const DEFAULT_SINCE = '2026-12-08';
const MAX_CANDIDATES_PER_RUN = 5;
const CATEGORIES = [['workHistory', 'jobTitle', 'employerName'], ['educationHistory', 'degree', 'schoolName']];

const totalEntries = (c) => ((c.workHistory || []).length + (c.educationHistory || []).length);

// Entries of one candidate to consider, newest first: [{ category, index, entry }].
function entriesNewestFirst(candidate, now = new Date()) {
  const { endYear } = require('./verificationReady');
  const out = [];
  CATEGORIES.forEach(([category]) => {
    (candidate[category] || []).forEach((entry, index) => {
      const dates = category === 'workHistory' ? `${entry.startDate || ''} to ${entry.endDate || 'present'}` : String(entry.graduationDate || '');
      out.push({ category, index, entry, year: endYear(dates, now) });
    });
  });
  return out.sort((a, b) => (b.year === null ? -1 : b.year) - (a.year === null ? -1 : a.year) || a.index - b.index);
}

async function startReadyCases({ now = new Date(), Candidate, VerificationCase, vc, env = process.env, max = MAX_CANDIDATES_PER_RUN } = {}) {
  const result = { candidates: 0, started: 0, skipped: 0 };
  if (env.AUTO_CASES === 'off') return Object.assign(result, { off: true });
  const C = Candidate || require('../models/Candidate');
  const V = VerificationCase || require('../models/VerificationCase');
  const cases = vc || require('./verificationCases');
  const { readyFilter, isReady } = require('./verificationReady');
  const { isIgnored, ignoreList } = require('./newMembers');
  const since = new Date(env.AUTO_CASES_SINCE || DEFAULT_SINCE);
  const ignore = ignoreList(env);

  // Candidates with more entries than the number already looked at. A new job added later is picked up; a candidate
  // fully looked at is not asked about again.
  const filter = Object.assign({}, readyFilter(), {
    createdAt: { $gte: since },
    $expr: { $gt: [{ $add: [{ $size: { $ifNull: ['$workHistory', []] } }, { $size: { $ifNull: ['$educationHistory', []] } }] }, { $ifNull: ['$autoCasesCount', 0] }] },
  });
  const list = await C.find(filter).sort({ createdAt: 1 }).limit(max * 3);
  for (const cand of list) {
    if (result.candidates >= max) break;
    if (isIgnored(cand.email, ignore) || !isReady(cand).ready) continue; // the query already says this; checked again here as a safety
    result.candidates += 1;
    let firstStarted = true;
    let failed = false;
    for (const { category, index, entry } of entriesNewestFirst(cand, now)) {
      if (entry.verified || entry.enrollmentVerifiedAt) { result.skipped += 1; continue; }
      if (category === 'workHistory' && entry.contactChoice === 'hold') { result.skipped += 1; continue; }
      const [, detailKey, subjectKey] = CATEGORIES.find((x) => x[0] === category);
      const had = await V.exists({ candidateId: cand._id, category, subject: entry[subjectKey], detail: entry[detailKey] || '' });
      if (had) { result.skipped += 1; continue; }
      try {
        // Only the first case of the batch emails the candidate; the rest land in the inbox and bell quietly.
        await cases.start(cand, category, index, {}, { quietEmail: !firstStarted });
        firstStarted = false;
        result.started += 1;
      } catch (err) {
        if (['no_entry', 'already_verified', 'exists', 'on_hold', 'bad_email'].includes(err.code)) { result.skipped += 1; continue; }
        failed = true;
        console.error('[auto cases] could not start a case:', err.message);
      }
    }
    // Remember how many entries were looked at, unless something unexpected failed (then try again next run).
    if (!failed) await C.updateOne({ _id: cand._id }, { $set: { autoCasesCount: totalEntries(cand) } });
  }
  return result;
}

module.exports = { startReadyCases, entriesNewestFirst, DEFAULT_SINCE, MAX_CANDIDATES_PER_RUN };
