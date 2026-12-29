// Verification cases: a fixed, one-person-friendly routine for verifying an employment or education entry.
//
//   day 0   case started: candidate gets a "we're checking" message in their PreCheckd inbox, and the first email
//           goes to the employer/school right away (automatic, if a contact email is saved). The one exception is
//           an address that is only a guess (a school directory guess): that first email waits until day 1 so
//           staff can check it before anything goes out
//   day 3   email (automatic) + phone call (staff, logged)
//   day 5   email (automatic) + phone call (staff, logged)
//   day 7   still unconfirmed: the case opens to the candidate with a request for help
//
// Days are weekdays in New York time. Staff resolve a case at any point as verified (the entry is marked
// verified on the profile) or unable to verify (neutral: it never counts against the candidate).
// Everything the candidate is asked happens in their PreCheckd inbox; email is only ever a generic nudge.
const VerificationCase = require('../models/VerificationCase');
const Candidate = require('../models/Candidate');
const Message = require('../models/Message');
const { notify } = require('./notifications');
const { businessDaysSince } = require('../utils/businessTime');
const { checkOutgoing } = require('../utils/messageSafety');

const OPEN_DAY = 7;
const SCHEDULE = [
  { key: 'email0', type: 'email', day: 0 },
  { key: 'email3', type: 'email', day: 3 },
  { key: 'call3', type: 'call', day: 3 },
  { key: 'email5', type: 'email', day: 5 },
  { key: 'call5', type: 'call', day: 5 },
  { key: 'open7', type: 'open', day: OPEN_DAY }
];
const MAX_FILES_PER_MESSAGE = 2;
const MAX_FILES_PER_CASE = 6;
// How long documents are kept after a case closes. One setting so counsel can change it without code; a case on
// legal hold is never purged. The case record itself (the log) is kept, documents are not part of it.
const keepFilesDays = () => Number(process.env.VERIFICATION_FILE_RETENTION_DAYS) || 365;
const retentionPhrase = () => { const d = keepFilesDays(); return d % 365 === 0 ? (d === 365 ? 'a year' : `${d / 365} years`) : d % 30 === 0 ? `${d / 30} months` : `${d} days`; };
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const FILE_TYPES = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const NO_SENSITIVE = 'Please do not send Social Security, card or bank account numbers here.';
const REDACT = 'Black out your Social Security number, pay amounts and account numbers first; we only need your name, the school or employer, and the dates.';
const fail = (code, msg) => { const e = new Error(msg || code); e.code = code; return e; };
const isWork = (c) => c.category === 'workHistory';
const noun = (c) => (isWork(c) ? 'employment' : 'education');

// Candidate-facing wording. Kept plain; never says anything about what the employer did or didn't say.
const TEXT = {
  start: (c) => `We've started verifying your ${isWork(c) ? `${c.detail ? c.detail + ' role' : 'role'} at` : `${c.detail ? c.detail + ' at' : 'time at'}`} ${c.subject}. This usually takes up to 7 business days and you don't need to do anything. If you know a good contact, such as ${isWork(c) ? 'someone in HR or a former manager' : 'the registrar or records office'}, you can reply here with their name and email or phone to speed it up. ${NO_SENSITIVE}`,
  open: (c) => isWork(c)
    ? `We haven't been able to confirm your time at ${c.subject} yet, and we could use your help. Could you reply with:\n\n1. The name and email or phone of someone in HR or payroll there, or a former manager who can confirm your dates\n2. Your exact start and end dates, if the ones on your profile are approximate\n3. Any other name you used while you worked there\n\nIf you have a document that shows it, such as an offer letter, you can attach it below. ${REDACT} ${NO_SENSITIVE}`
    : `We haven't been able to confirm your time at ${c.subject} yet, and we could use your help. Could you reply with:\n\n1. The name and email or phone of the registrar or records office\n2. Your exact graduation date, if the one on your profile is approximate\n3. Any other name you used while you were enrolled\n\nIf you have a document that shows it, such as a diploma or transcript, you can attach it below. ${REDACT} ${NO_SENSITIVE}`,
  docs: (c) => isWork(c)
    ? `If it's easier, you can attach a document that shows your time at ${c.subject}, such as an offer letter or a pay stub. ${REDACT} Use the attach button below your reply.`
    : `If it's easier, you can attach a document that shows your time at ${c.subject}, such as a diploma or transcript. ${REDACT} Use the attach button below your reply.`,
  verified: (c) => `Good news: your ${noun(c)} at ${c.subject} is now verified and shows as verified on your profile.`,
  unable: (c) => `We weren't able to confirm your ${noun(c)} at ${c.subject}. It stays on your profile as unverified, and this doesn't count against you. If you can get us a new contact for them, reply here and we'll try again.`
};

const logLine = (c, text) => { c.log.push({ at: new Date(), text }); };

// ---- sending into the candidate's inbox --------------------------------

async function toCandidate(c, text, { email = true } = {}) {
  const cand = await Candidate.findById(c.candidateId);
  if (!cand) return null;
  const m = await Message.create({ verificationCaseId: c._id, senderType: 'system', recipientType: 'candidate', recipientId: cand._id, body: text });
  c.turn = 'candidate';
  await notify('candidate', cand._id, 'verification', 'You have a message from PreCheckd Verification', `/messages/verification/${c._id}`);
  if (cand.email && email) {
    try { await require('./emailService').sendVerificationNoticeEmail(cand.email, cand.firstName, c._id); }
    catch (e) { console.error('[verification] candidate email failed:', e.message); }
  }
  return m;
}

// ---- starting ----------------------------------------------------------

function snapshot(candidate, category, index) {
  const e = (candidate[category] || [])[index];
  if (!e) throw fail('no_entry', 'Entry not found');
  return category === 'workHistory'
    ? { subject: e.employerName, detail: e.jobTitle, dates: `${e.startDate || '?'} to ${e.endDate || 'present'}`, verified: e.verified }
    : { subject: e.schoolName, detail: e.degree, dates: e.graduationDate || '', verified: e.verified };
}

// Throws .code: no_entry | already_verified | exists. opts.quietEmail skips the candidate's "you have a message" email
// (used for the 2nd, 3rd... case of an automatic batch so one person is not sent seventeen emails); the inbox message and
// bell still happen.
async function start(candidate, category, index, contact = {}, opts = {}) {
  if (!['workHistory', 'educationHistory'].includes(category)) throw fail('no_entry');
  const snap = snapshot(candidate, category, index);
  const k = cleanContact(contact);
  if (k.email && !looksLikeEmail(k.email)) throw fail('bad_email', 'That email does not look right');
  if (snap.verified) throw fail('already_verified', 'Already verified');
  const entry = (candidate[category] || [])[index];
  // The candidate said not to contact this employer yet.
  if (category === 'workHistory' && entry && entry.contactChoice === 'hold') throw fail('on_hold', 'The candidate asked us not to contact this employer yet');
  const open = await VerificationCase.findOne({ candidateId: candidate._id, category, subject: snap.subject, detail: snap.detail, status: { $in: ['outreach', 'with_candidate'] } });
  if (open) throw fail('exists', 'A case is already open for this entry');
  // The contact the candidate named (manager, HR or a coworker) is used unless staff typed one.
  let fromCandidate = false;
  if (category === 'workHistory' && entry && entry.manager && entry.manager.email && !k.email) {
    k.name = k.name || entry.manager.name || ''; k.email = String(entry.manager.email).toLowerCase(); k.phone = k.phone || entry.manager.phone || '';
    fromCandidate = true;
  }
  // A school picked from the directory brings its registrar address (unless staff typed one).
  let schoolId = null; let contactStatus = 'manual'; let contactOut = k;
  if (category === 'educationHistory') {
    const entry = (candidate.educationHistory || [])[index];
    const school = entry && entry.schoolId ? await require('../models/School').findById(entry.schoolId) : null;
    if (school) {
      schoolId = school._id;
      if (!k.email && school.registrarEmail && school.emailStatus !== 'needs_research') {
        contactOut = { ...k, email: school.registrarEmail, phone: k.phone || school.registrarPhone || '' };
        contactStatus = school.emailStatus;
      }
    }
  }
  const authz = candidate.releaseAuthorization || {};
  const c = await VerificationCase.create({
    candidateId: candidate._id, category, subject: snap.subject, detail: snap.detail, dates: snap.dates,
    contact: contactOut, contactStatus, schoolId,
    wantsReference: category === 'workHistory' && Boolean(entry && entry.contactChoice === 'verify_reference'),
    claims: category === 'workHistory' ? require('./jobClaims').forCase(entry, fromCandidate) : [],
    authorization: { version: authz.version || null, typedName: authz.typedName || null, acceptedAt: authz.acceptedAt || null },
    status: 'outreach', startedAt: new Date(),
    steps: SCHEDULE.map((s) => ({ ...s, doneAt: null, note: '' }))
  });
  logLine(c, 'Case started');
  if (fromCandidate) {
    logLine(c, `Contact came from the candidate (${c.contact.email})${require('./jobContacts').isFreeMail(c.contact.email) ? ': heads up, this is a personal email address, not a work one' : ''}`);
    if (c.wantsReference) logLine(c, 'Candidate also asked us to ask whether this contact would be a reference');
    if ((c.claims || []).length) logLine(c, `Candidate says this contact was their manager and asked them to confirm ${c.claims.length} claim${c.claims.length === 1 ? '' : 's'}`);
  }
  await toCandidate(c, TEXT.start(c), { email: !opts.quietEmail });
  await sendDueEmails(c, Date.now(), candidate); // the first email goes out now, not tomorrow
  await c.save();
  return c;
}

function cleanContact(x = {}) {
  const t = (v, n) => String(v || '').trim().slice(0, n);
  return { name: t(x.name, 120), email: t(x.email, 200).toLowerCase(), phone: t(x.phone, 40) };
}
const looksLikeEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

async function saveContact(c, contact) {
  const k = cleanContact(contact);
  if (k.email && !looksLikeEmail(k.email)) throw fail('bad_email', 'That email does not look right');
  c.contact = k;
  logLine(c, 'Contact saved');
  await c.save();
  return c;
}

// ---- the routine -------------------------------------------------------

const dayOf = (c, now = Date.now()) => businessDaysSince(c.startedAt, now);
// The first email is due at once, except to a guessed address, which waits a business day for staff to check it.
const heldGuess = (c, s, now) => s.key === 'email0' && c.contactStatus === 'guessed' && dayOf(c, now) < 1;
const dueSteps = (c, now) => (c.status === 'outreach' ? c.steps.filter((s) => !s.doneAt && s.day <= dayOf(c, now) && !heldGuess(c, s, now)) : []);

// What staff should do next on a case.
function nextAction(c, now = Date.now()) {
  if (['verified', 'unable'].includes(c.status)) return { label: 'Closed', kind: 'closed' };
  if (c.turn === 'staff') return { label: 'Candidate replied: your turn', kind: 'reply' };
  if (c.managerAnswer && c.managerAnswer.answeredAt) return { label: 'The contact answered on the confirm page: review it and close the case', kind: 'reply' };
  if (c.status === 'with_candidate') return { label: 'Waiting on the candidate', kind: 'wait' };
  const due = dueSteps(c, now);
  const call = due.find((s) => s.type === 'call');
  if (call) return { label: `Call today (day ${call.day} call)`, kind: 'call' };
  const email = due.find((s) => s.type === 'email');
  if (email && !c.contact.email) return { label: 'Add an employer email so the day ' + email.day + ' email can go out', kind: 'contact' };
  const held = c.steps.find((s) => !s.doneAt && heldGuess(c, s, now));
  if (held && c.contact.email) return { label: 'Check the guessed address: the first email goes out on the next business day', kind: 'contact' };
  const next = c.steps.filter((s) => !s.doneAt).sort((a, b) => a.day - b.day)[0];
  return { label: next ? `Next: day ${next.day} ${next.type === 'open' ? 'opens to the candidate' : next.type}` : 'Waiting', kind: 'wait' };
}

// Hourly: send due emails (one per case per run, earlier ones marked skipped), open cases that hit day 7.
// Sends whatever employer/school email is due on a case (one per run; earlier missed ones are marked skipped).
// Returns true when one went out. A failure leaves the step open so the hourly run tries again.
async function sendDueEmails(c, now = Date.now(), cand = null) {
  const emails = dueSteps(c, now).filter((s) => s.type === 'email');
  if (!emails.length || !c.contact.email) return false;
  const latest = emails[emails.length - 1];
  for (const s of emails) { s.doneAt = new Date(now); if (s !== latest) s.note = 'skipped'; }
  cand = cand || await Candidate.findById(c.candidateId);
  try {
    const sendsDob = c.category === 'educationHistory' && c.contactStatus === 'confirmed' && cand && cand.verificationDob;
    let pdf = null;
    if (cand && c.authorization && c.authorization.acceptedAt) {
      try { pdf = await require('./releaseAuthorization').pdfFor({ candidate: cand, kind: c.category, subject: c.subject, detail: c.detail, dates: c.dates, caseId: c._id }); } catch (e) { console.error('[verification] authorization PDF failed:', e.message); }
    }
    await require('./emailService').sendEmployerVerificationEmail({
      to: c.contact.email, contactName: c.contact.name, kind: c.category, candidateName: cand ? `${cand.firstName} ${cand.lastName || ''}`.trim() : 'A PreCheckd member',
      subject: c.subject, detail: c.detail, dates: c.dates, attempt: c.steps.filter((x) => x.type === 'email' && x.doneAt).length,
      authorizedOn: c.authorization && c.authorization.acceptedAt, pdf,
      dob: sendsDob ? cand.verificationDob : null, priorNames: sendsDob ? cand.verificationPriorNames : null,
      dobPending: c.category === 'educationHistory' && !sendsDob,
      confirmUrl: c.category === 'workHistory' ? confirmUrlFor(c) : null
    });
    logLine(c, `Emailed ${c.contact.email} (day ${latest.day})`);
    return true;
  } catch (e) {
    latest.doneAt = null; // try again next hour
    console.error('[verification] employer email failed:', e.message);
    return false;
  }
}

async function runDue(now = Date.now()) {
  const counts = { emails: 0, opened: 0 };
  const cases = await VerificationCase.find({ status: 'outreach' });
  for (const c of cases) {
    const due = dueSteps(c, now);
    if (await sendDueEmails(c, now)) counts.emails++;
    const open = due.find((s) => s.type === 'open');
    if (open && !open.doneAt) {
      open.doneAt = new Date(now);
      c.status = 'with_candidate';
      c.openedAt = new Date(now);
      logLine(c, 'Day 7: opened to the candidate');
      await toCandidate(c, TEXT.open(c));
      counts.opened++;
    }
    await c.save();
  }
  return counts;
}

// ---- the one-time confirm page -------------------------------------------
// The contact gets a link in the employer email. The token is the case id plus an HMAC of it, so every email in the
// routine carries the same link and nothing extra is stored. It stops working when the case closes.
const crypto = require('crypto');
const tokenSig = (id) => crypto.createHmac('sha256', (process.env.SESSION_SECRET || 'dev-secret-key') + ':confirm-job').update(String(id)).digest('base64url').slice(0, 32);
const confirmToken = (c) => `${c._id}.${tokenSig(c._id)}`;
const confirmUrlFor = (c) => `${process.env.APP_BASE_URL || 'https://precheckd.com'}/confirm-job/${confirmToken(c)}`;
function caseIdFromToken(token) {
  const [id, sig] = String(token || '').split('.');
  if (!/^[0-9a-f]{24}$/.test(id || '') || !sig) return null;
  const want = Buffer.from(tokenSig(id)); const got = Buffer.from(sig);
  return want.length === got.length && crypto.timingSafeEqual(want, got) ? id : null;
}
const clipText = (v, n) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, n);

// answer === undefined: just load what the page shows. Otherwise { answer, correctedTitle, correctedDates, referenceWilling }.
// Returns { found, closed, already, needsAnswer, error, info }.
async function answerManager(token, body, { now = new Date() } = {}) {
  const id = caseIdFromToken(token);
  if (!id) return { found: false };
  const c = await VerificationCase.findById(id).catch(() => null);
  if (!c || c.category !== 'workHistory') return { found: false };
  const cand = await Candidate.findById(c.candidateId);
  const info = { name: cand ? `${cand.firstName} ${cand.lastName || ''}`.trim() : 'A PreCheckd member', title: c.detail, employer: c.subject, dates: c.dates, wantsReference: Boolean(c.wantsReference), contactName: (c.contact && c.contact.name) || '', claims: (c.claims || []).map((x) => x.text) };
  if (['verified', 'unable'].includes(c.status)) return { found: true, closed: true, info };
  if (c.managerAnswer && c.managerAnswer.answeredAt) return { found: true, already: true, info };
  if (body === undefined) return { found: true, info };
  const answer = String(body.answer || '');
  if (!['accurate', 'different', 'cannot'].includes(answer)) return { found: true, needsAnswer: true, info };
  const correctedTitle = clipText(body.correctedTitle, 200); const correctedDates = clipText(body.correctedDates, 200);
  if (answer === 'different' && !correctedTitle && !correctedDates) return { found: true, needsAnswer: true, error: 'Tell us what is different: the title, the dates, or both.', info };
  const ref = c.wantsReference ? (body.referenceWilling === 'yes' ? true : body.referenceWilling === 'no' ? false : null) : null;
  // An optional written reference: only with a yes, and only from someone who confirmed the job.
  let refInput = null;
  if (ref === true && answer !== 'cannot') {
    const chk = require('./references').check({ name: body.refName, title: body.refTitle, note: body.refNote });
    if (chk.error) return { found: true, needsAnswer: true, error: chk.error, info };
    if (!chk.empty) refInput = chk;
  }
  // Per-claim answers (only when the contact could confirm the job; unanswered claims stay unanswered).
  let claimLog = '';
  if (answer !== 'cannot' && (c.claims || []).length) {
    const got = require('./jobClaims').parseAnswers(c, body);
    got.forEach((g) => { c.claims[g.i].answer = g.answer; });
    if (got.length) claimLog = `; claims: ${got.map((g) => `${g.answer === 'accurate' ? 'accurate' : g.answer === 'not_accurate' ? 'not accurate' : 'cannot confirm'}`).join(', ')} (${got.length} of ${c.claims.length} answered)`;
  }
  c.managerAnswer = { answer, correctedTitle: answer === 'different' ? correctedTitle : '', correctedDates: answer === 'different' ? correctedDates : '', referenceWilling: ref, answeredAt: now };
  if (answer !== 'cannot') c.contactStatus = 'confirmed';
  logLine(c, `The contact answered on the confirm page: ${answer === 'accurate' ? 'accurate' : answer === 'different' ? `different (${[correctedTitle && `title: ${correctedTitle}`, correctedDates && `dates: ${correctedDates}`].filter(Boolean).join('; ')})` : 'cannot confirm'}${ref === true ? '; willing to be a reference' : ref === false ? '; not willing to be a reference' : ''}${claimLog}`);
  await c.save();
  try {
    await require('./emailService').sendStaffAlertEmail({
      subject: 'A contact answered a job verification', headline: 'A contact answered on the confirm page',
      paragraphs: [`${info.name}, ${info.title} at ${info.employer}: ${answer}.`],
      buttonUrl: `https://${process.env.ADMIN_HOSTNAME || 'admin.precheckd.com'}/verification-cases/${c._id}`, buttonLabel: 'Open the case'
    });
  } catch (e) { console.error('[verification] staff alert failed:', e.message); }
  let reference = null;
  if (refInput) {
    try {
      reference = await require('./references').submit(c, refInput, { personalEmail: require('./jobContacts').isFreeMail(c.contact && c.contact.email) });
      await require('./emailService').sendStaffAlertEmail({
        subject: 'A reference is waiting for review', headline: 'A manager left a reference',
        paragraphs: [`${refInput.name}, ${refInput.title}, about ${info.name} (${info.title} at ${info.employer}). It stays hidden until you approve it.`],
        buttonUrl: `https://${process.env.ADMIN_HOSTNAME || 'admin.precheckd.com'}/reference-reviews`, buttonLabel: 'Review references'
      });
    } catch (e) { console.error('[verification] reference save or alert failed:', e.message); }
  }
  return { found: true, answered: true, info, reference };
}

// ---- staff actions -----------------------------------------------------

// Staff approve the claims the manager called accurate. Only then do recruiters see them ("Confirmed by former manager").
async function approveClaims(c) {
  if (!(c.claims || []).some((x) => x.answer === 'accurate' && !x.approvedAt)) throw fail('invalid', 'No claims are waiting for approval');
  const cand = await Candidate.findById(c.candidateId);
  if (!cand) throw fail('invalid', 'Candidate not found');
  const personalEmail = require('./jobContacts').isFreeMail(c.contact && c.contact.email);
  const r = await require('./jobClaims').approve(c, cand, { personalEmail });
  if (r.approved) { await cand.save(); c.markModified('claims'); }
  logLine(c, `Approved ${r.approved} claim${r.approved === 1 ? '' : 's'} for recruiters${r.skipped ? `; ${r.skipped} skipped because the candidate changed the words` : ''}${personalEmail && r.approved ? ' (answered from a personal email address)' : ''}`);
  await c.save();
  return r;
}

const OUTCOMES = { reached: 'Reached someone', voicemail: 'Left a voicemail', none: 'No answer', wrong: 'Wrong or dead number' };

// Marks the earliest due call done and records what happened.
async function logCall(c, outcome) {
  if (!OUTCOMES[outcome]) throw fail('invalid', 'Pick an outcome');
  const step = dueSteps(c).find((s) => s.type === 'call') || c.steps.find((s) => s.type === 'call' && !s.doneAt);
  if (step) { step.doneAt = new Date(); step.note = OUTCOMES[outcome]; }
  logLine(c, `Call: ${OUTCOMES[outcome]}`);
  await c.save();
  return c;
}

async function note(c, text) {
  const t = String(text || '').trim().slice(0, 1000);
  if (!t) throw fail('invalid', 'Write a note');
  logLine(c, `Note: ${t}`);
  await c.save();
  return c;
}

async function openNow(c) {
  if (c.status !== 'outreach') throw fail('invalid', 'Already with the candidate');
  c.status = 'with_candidate'; c.openedAt = new Date();
  const open = c.steps.find((s) => s.type === 'open'); if (open) open.doneAt = new Date();
  logLine(c, 'Opened to the candidate early');
  await toCandidate(c, TEXT.open(c));
  await c.save();
  return c;
}

async function staffReply(c, body) {
  const text = String(body || '').trim();
  if (!text) throw fail('empty', 'Write a message');
  await toCandidate(c, text.slice(0, 4000));
  logLine(c, 'Messaged the candidate');
  await c.save();
  return c;
}

// Marks the matching profile entry verified (matched by name and title, not position) and tells the candidate.
// via: 'source' (the employer or school confirmed it) or 'documents'. It decides the words recruiters see.
async function resolve(c, outcome, via) {
  if (!['verified', 'unable'].includes(outcome)) throw fail('invalid');
  if (['verified', 'unable'].includes(c.status)) throw fail('closed', 'Already closed');
  const cand = await Candidate.findById(c.candidateId);
  if (outcome === 'verified' && cand) {
    const e = (cand[c.category] || []).find((x) => (isWork(c) ? x.employerName === c.subject && x.jobTitle === c.detail : x.schoolName === c.subject && x.degree === c.detail));
    if (e) { e.verified = true; e.verifiedAt = new Date(); e.verifiedVia = require('../utils/verificationTags').VIA.includes(via) ? via : null; if (!isWork(c)) e.enrollmentVerifiedAt = null; cand.markModified(c.category); await cand.save(); require('./updates').sweepCandidateLater(cand._id); }
    else logLine(c, 'Profile entry not found (edited since?): mark it verified by hand');
  }
  c.status = outcome; c.closedAt = new Date(); c.turn = null;
  logLine(c, outcome === 'verified' ? 'Verified' : 'Closed: unable to verify');
  await toCandidate(c, TEXT[outcome](c));
  c.turn = null;
  await c.save();
  // The date of birth is deleted as soon as no degree check still needs it.
  if (cand && c.category === 'educationHistory') { try { await require('./educationDob').purgeIfDone(cand); } catch (e) { console.error('[verification] DOB purge failed:', e.message); } }
  return c;
}

// Staff: a person answered from this address, so it is good and the date of birth may go to it.
async function confirmContact(c) {
  if (!c.contact.email) throw fail('invalid', 'No address to confirm');
  c.contactStatus = 'confirmed';
  logLine(c, 'Address confirmed: a person replied');
  await c.save();
  if (c.schoolId) await require('../models/School').updateOne({ _id: c.schoolId, registrarEmail: c.contact.email }, { $set: { emailStatus: 'confirmed', checkedAt: new Date() } });
  return c;
}

// A hard bounce: the address is no good. The school goes back to research and open cases lose the address.
async function addressBounced(address) {
  const a = String(address || '').trim().toLowerCase();
  if (!a) return;
  await require('../models/School').updateMany({ registrarEmail: a }, { $set: { emailStatus: 'needs_research', checkedAt: new Date() } });
  const open = await VerificationCase.find({ 'contact.email': a, status: 'outreach' });
  for (const c of open) { c.contact.email = ''; c.contactStatus = 'manual'; logLine(c, `Email to ${a} bounced: find another address`); await c.save(); }
}

// ---- candidate side ----------------------------------------------------

async function ownCase(candidateId, id) {
  const c = await VerificationCase.findOne({ _id: id, candidateId }).catch(() => null);
  if (!c) throw fail('not_found', 'Not found');
  return c;
}

async function thread(candidateId, id) {
  const c = await ownCase(candidateId, id);
  const messages = await Message.find({ verificationCaseId: c._id }).sort({ sentAt: 1 });
  await Message.updateMany({ verificationCaseId: c._id, recipientType: 'candidate', readAt: null }, { readAt: new Date() });
  return { c, messages };
}

// Recognizes the real file type from its first bytes, so a renamed file can't slip through.
function sniff(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.slice(0, 4).toString('latin1') === '%PDF') return 'application/pdf';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(1, 4).toString('latin1') === 'PNG' && buf[0] === 0x89) return 'image/png';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}
const safeName = (n) => String(n || 'document').split(/[\\/]/).pop().replace(/[^\w.\- ()]/g, '').slice(0, 80) || 'document';

// Throws .code: not_found | empty | unsafe | closed | too_many | bad_file | too_big.
// A message needs text or a file. Files go to private storage and are never linked from the candidate's profile.
async function candidateReply(candidate, id, body, files = []) {
  const c = await ownCase(candidate._id, id);
  const text = String(body || '').trim();
  files = (files || []).filter(Boolean);
  if (!text && !files.length) throw fail('empty');
  if (text) { const unsafe = checkOutgoing(text); if (unsafe) throw fail('unsafe', unsafe.message); }
  if (c.status === 'verified') throw fail('closed');
  const attachments = [];
  if (files.length) {
    if (files.length > MAX_FILES_PER_MESSAGE) throw fail('too_many');
    const prior = (await Message.find({ verificationCaseId: c._id })).reduce((n, m) => n + (m.attachments || []).length, 0);
    if (prior + files.length > MAX_FILES_PER_CASE) throw fail('too_many');
    for (const f of files) {
      if (!f.buffer || f.size > MAX_FILE_BYTES || f.buffer.length > MAX_FILE_BYTES) throw fail('too_big');
      const type = sniff(f.buffer);
      if (!type || !FILE_TYPES[type]) throw fail('bad_file');
    }
    const s3 = require('../utils/s3Upload');
    for (const f of files) {
      const type = sniff(f.buffer);
      let key;
      try { key = await s3.uploadPrivateDocument('verification-docs', String(c._id), { buffer: f.buffer, mimetype: type }, FILE_TYPES[type]); }
      catch (e) {
        console.error('[verification] document upload failed:', e.message);
        // Files already stored for this message are removed so nothing is left behind.
        for (const a of attachments) await s3.deletePrivateObject(a.key);
        throw fail('unavailable', 'Uploads unavailable');
      }
      attachments.push({ key, name: safeName(f.originalname), mime: type, size: f.buffer.length });
    }
  }
  await Message.create({ verificationCaseId: c._id, senderType: 'candidate', senderId: candidate._id, recipientType: 'system', body: (text || '(attached a file)').slice(0, 4000), attachments });
  c.turn = 'staff';
  // A reply after "unable to verify" means they have something new: it goes back in the queue.
  if (c.status === 'unable') { c.status = 'with_candidate'; c.closedAt = null; logLine(c, 'Candidate replied after closing: reopened'); }
  else logLine(c, attachments.length ? `Candidate replied with ${attachments.length} file${attachments.length === 1 ? '' : 's'}` : 'Candidate replied');
  await c.save();
  try {
    await require('./emailService').sendStaffAlertEmail({
      subject: 'Verification reply waiting', headline: 'A candidate replied on a verification case',
      paragraphs: [`${candidate.firstName} ${candidate.lastName || ''} replied about ${c.subject}.`.trim()],
      buttonUrl: `https://${process.env.ADMIN_HOSTNAME || 'admin.precheckd.com'}/verification-cases/${c._id}`, buttonLabel: 'Open the case'
    });
  } catch (e) { console.error('[verification] staff alert failed:', e.message); }
  return c;
}

// Legal hold: files on this case are never auto-deleted until staff release it. (Staff can still delete by hand.)
async function setLegalHold(c, on, reason) {
  c.legalHold = !!on;
  c.legalHoldAt = on ? new Date() : null;
  logLine(c, on ? `Legal hold ON${reason ? ': ' + String(reason).trim().slice(0, 300) : ''}` : 'Legal hold released');
  await c.save();
  return c;
}

// ---- documents (staff side) --------------------------------------------

// The stored file behind a link on the case page, or null.
async function fileFor(caseId, messageId, index) {
  const m = await Message.findById(messageId).catch(() => null);
  if (!m || String(m.verificationCaseId) !== String(caseId)) return null;
  return (m.attachments || [])[Number(index)] || null;
}

async function deleteFile(c, messageId, index) {
  const m = await Message.findById(messageId).catch(() => null);
  if (!m || String(m.verificationCaseId) !== String(c._id) || !(m.attachments || [])[Number(index)]) throw fail('not_found');
  const [f] = m.attachments.splice(Number(index), 1);
  await require('../utils/s3Upload').deletePrivateObject(f.key);
  await m.save();
  logLine(c, `Deleted file ${f.name}`);
  await c.save();
  return c;
}

// Hourly: documents are kept for the retention period after a case closes, then removed. Legal-hold cases are skipped.
async function purgeOldFiles(now = Date.now()) {
  const cutoff = now - keepFilesDays() * 86400000;
  const closed = await VerificationCase.find({ status: { $in: ['verified', 'unable'] } });
  let n = 0;
  for (const c of closed) {
    if (c.legalHold || !c.closedAt || c.closedAt.getTime() > cutoff) continue;
    const msgs = await Message.find({ verificationCaseId: c._id });
    let here = 0;
    for (const m of msgs) {
      if (!(m.attachments || []).length) continue;
      for (const f of m.attachments) { await require('../utils/s3Upload').deletePrivateObject(f.key); here++; }
      m.attachments = []; await m.save();
    }
    if (here) { n += here; logLine(c, `Documents removed (${retentionPhrase()} after closing)`); await c.save(); }
  }
  return n;
}

// Mail page rows: one per case, most recent message first.
async function inboxRows(candidateId) {
  const cases = await VerificationCase.find({ candidateId });
  const rows = [];
  for (const c of cases) {
    const msgs = await Message.find({ verificationCaseId: c._id }).sort({ sentAt: -1 });
    if (!msgs.length) continue;
    const unread = msgs.filter((m) => m.recipientType === 'candidate' && !m.readAt).length;
    rows.push({ id: String(c._id), subject: c.subject, last: msgs[0], unread });
  }
  return rows;
}

// Daily staff digest: what needs doing today.
async function digestSummary(now = Date.now()) {
  const cases = await VerificationCase.find({ status: { $in: ['outreach', 'with_candidate'] } });
  const acts = cases.map((c) => nextAction(c, now));
  return { open: cases.length, calls: acts.filter((a) => a.kind === 'call').length, replies: acts.filter((a) => a.kind === 'reply').length, contacts: acts.filter((a) => a.kind === 'contact').length };
}
async function sendDigest() {
  const d = await digestSummary();
  if (!d.calls && !d.replies && !d.contacts) return 0;
  await require('./emailService').sendStaffAlertEmail({
    subject: 'Verification cases: today', headline: 'Verification cases needing you today',
    paragraphs: [`${d.calls} call${d.calls === 1 ? '' : 's'} due, ${d.replies} candidate repl${d.replies === 1 ? 'y' : 'ies'} waiting, ${d.contacts} missing a contact email. ${d.open} open in all.`],
    buttonUrl: `https://${process.env.ADMIN_HOSTNAME || 'admin.precheckd.com'}/verification-cases`, buttonLabel: 'Open the queue'
  });
  return d.calls + d.replies + d.contacts;
}

module.exports = {
  confirmToken, confirmUrlFor, caseIdFromToken, answerManager,
  approveClaims, confirmContact, addressBounced, MAX_FILES_PER_MESSAGE, MAX_FILES_PER_CASE, keepFilesDays, retentionPhrase, setLegalHold, sniff, fileFor, deleteFile, purgeOldFiles, OPEN_DAY, SCHEDULE, OUTCOMES, TEXT, start, saveContact, dayOf, dueSteps, nextAction, sendDueEmails, runDue, logCall, note, openNow, staffReply, resolve, thread, candidateReply, inboxRows, digestSummary, sendDigest };
