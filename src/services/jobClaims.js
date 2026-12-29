// "Claims" on a job: up to 3 short things the candidate wants their former manager to confirm (a number, a result), for
// the roles no skills test can cover. Kent's rules (Dec 16): only a contact the candidate says was their manager is asked;
// the manager answers each claim (accurate / not accurate / can't confirm) on the same one-time confirm page; a claim shows
// to recruiters only after the manager called it accurate AND staff approved it; recruiters see "Confirmed by former
// manager", never the manager's name; editing a claim's words makes a new, unconfirmed claim; claims on jobs that are
// not verified yet only (they live on the "Who can confirm your jobs" page).
const { scanText } = require('../utils/textScan');

const MAX_CLAIMS = 3;
const MAX_LEN = 200;
const ANSWERS = ['accurate', 'not_accurate', 'cannot'];
const CONTACT_CODES = ['email', 'phone', 'link', 'off_platform'];
const clean = (v) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, MAX_LEN);
const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

// Sets job.claims from the texts the candidate typed. A text that matches an existing claim keeps it (and its
// confirmation); any other text is a new, unconfirmed claim. Returns { error } or { changed }.
function applyClaims(job, texts) {
  const wanted = [];
  for (const t of Array.isArray(texts) ? texts : []) {
    const text = clean(t);
    if (!text || wanted.some((w) => same(w, text))) continue;
    if (scanText(text).some((m) => CONTACT_CODES.includes(m.code))) return { error: 'Please leave phone numbers, email addresses and links out of what you ask your manager to confirm.' };
    wanted.push(text);
  }
  if (wanted.length > MAX_CLAIMS) return { error: `You can ask your manager to confirm up to ${MAX_CLAIMS} things per job.` };
  const before = (job.claims || []).map((c) => c.text).join('\n');
  const existing = job.claims || [];
  job.claims = wanted.map((text) => existing.find((c) => same(c.text, text)) || { text, confirmedAt: null, personalEmail: false });
  return { changed: before !== job.claims.map((c) => c.text).join('\n') };
}

// What goes onto a new case: only when the contact came from the candidate, the candidate said that person was their
// manager, and the job is not on hold. Returns [] otherwise.
function forCase(entry, fromCandidate) {
  if (!fromCandidate || !entry || entry.contactChoice === 'hold') return [];
  if (!(entry.manager && entry.manager.isManager && entry.manager.email)) return [];
  return (entry.claims || []).filter((c) => c && c._id && c.text).slice(0, MAX_CLAIMS).map((c) => ({ claimId: c._id, text: c.text, answer: null, approvedAt: null }));
}

// The manager's answers from the confirm page: { claim_0: 'accurate', ... } by position. Unknown values are ignored.
function parseAnswers(c, body) {
  const out = [];
  (c.claims || []).forEach((cl, i) => {
    const v = String(body[`claim_${i}`] || '');
    if (ANSWERS.includes(v)) out.push({ i, answer: v });
  });
  return out;
}

// Staff approve every claim the manager called accurate. The matching claim on the candidate's job must still have the
// same words (an edited claim is a new one and gets no confirmation). Returns { approved, skipped }.
async function approve(c, candidate, { now = new Date(), personalEmail = false } = {}) {
  const job = (candidate.workHistory || []).find((j) => same(j.employerName, c.subject) && same(j.jobTitle, c.detail));
  let approved = 0; let skipped = 0;
  for (const cl of c.claims || []) {
    if (cl.answer !== 'accurate' || cl.approvedAt) continue;
    const live = job && (job.claims || []).find((x) => String(x._id) === String(cl.claimId) && same(x.text, cl.text));
    if (!live) { skipped += 1; continue; }
    live.confirmedAt = now; live.personalEmail = Boolean(personalEmail);
    cl.approvedAt = now; approved += 1;
  }
  if (approved && typeof candidate.markModified === 'function') candidate.markModified('workHistory');
  return { approved, skipped };
}

// What a recruiter sees under a job: only claims that are confirmed.
const confirmedOf = (job) => ((job && job.claims) || []).filter((c) => c.confirmedAt);

// A job that came from a browser form must never bring its own verification, claims or contact. Takes what was posted and
// the candidate's saved jobs; a job that matches a saved one (employer + title + start) keeps the SAVED verified flag,
// claims and contact, and any other job starts unverified with none. Returns plain objects.
const jobKey = (j) => [j.employerName, j.jobTitle, j.startDate].map((x) => String(x || '').trim().toLowerCase()).join('|');
function guardSubmitted(submitted, saved) {
  const byKey = new Map((saved || []).map((j) => [jobKey(j), j]));
  return (Array.isArray(submitted) ? submitted : []).map((e) => {
    const base = { ...(e && typeof e.toObject === 'function' ? e.toObject() : e) };
    const old = byKey.get(jobKey(e));
    const keep = old ? (typeof old.toObject === 'function' ? old.toObject() : old) : null;
    return {
      ...base,
      verified: keep ? Boolean(keep.verified) : false,
      verifiedAt: keep ? keep.verifiedAt || null : null,
      verifiedVia: keep ? keep.verifiedVia || null : null,
      // The end date was part of what the employer confirmed, so it cannot be changed under a verified job.
      endDate: keep && keep.verified ? keep.endDate || null : base.endDate,
      contactChoice: keep ? keep.contactChoice || null : null,
      manager: keep ? keep.manager || {} : {},
      claims: keep ? keep.claims || [] : []
    };
  });
}

module.exports = { guardSubmitted, jobKey, MAX_CLAIMS, MAX_LEN, ANSWERS, applyClaims, forCase, parseAnswers, approve, confirmedOf };
