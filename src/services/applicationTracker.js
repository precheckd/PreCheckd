// Tracker logic that touches the database (roadmap #5): turning a received mail
// into a tracker update, and applying it. The reading itself lives in
// utils/applicationParser.js (pure rules, no database).
//
// Two paths:
//   - AUTOMATIC: when the reading is sure (the mail is clearly about one entry,
//     or it names both the company and the role), the update is applied at once,
//     listed on the tracker under "Updated automatically", and can be undone.
//   - SUGGESTION: anything less sure waits as a suggestion the member confirms.
// AUTO_TRACKER=off turns the automatic path off (everything becomes a suggestion).
const Application = require('../models/Application');
const { parseMail, matchApplicationScored, employerDomain, norm, parseInterviewDate } = require('../utils/applicationParser');

const RANK = { applied: 0, screening: 1, interviewing: 2, offer: 3 };

// A mail that only matches an entry by the company name appearing in its text (score 50) is
// not sure enough to change anything by itself; the employer's own sending domain or better is.
const AUTO_MIN_MATCH_SCORE = 60;

const autoOn = () => String(process.env.AUTO_TRACKER || '').toLowerCase() !== 'off';

// Builds the update for one received mail, or null. Never throws: a failure
// here must not stop mail from being delivered.
async function suggestFor({ ownerId, mail }) {
  try {
    const parsed = parseMail(mail);
    if (!parsed || !parsed.company) return null;
    const interviewDay = parsed.kind === 'interview_request' ? parseInterviewDate(mail.textBody, mail.receivedAt) : null;
    const withDay = (s) => (interviewDay ? { ...s, interviewDay } : s);

    const apps = await Application.find({ candidateId: ownerId })
      .select('company roleTitle status senderDomain messageIds');

    if (parsed.kind === 'application_received') {
      const known = apps.find((a) =>
        norm(a.company) === norm(parsed.company)
        && (!parsed.role || !a.roleTitle || norm(a.roleTitle) === norm(parsed.role)));
      if (known) return null; // already on the tracker
      return { action: 'new_application', kind: parsed.kind, company: parsed.company, role: parsed.role, status: 'applied', state: 'pending', confidence: parsed.confidence, auto: autoOn() && parsed.confidence === 'high' };
    }

    const hit = matchApplicationScored(mail, apps);
    if (hit) {
      const match = hit.app;
      if (match.status === parsed.status) return null;
      // Don't suggest a step backwards (an "assessment" mail after they are already interviewing).
      const live = match.status in RANK;
      if (live && parsed.status in RANK && RANK[parsed.status] <= RANK[match.status]) return null;
      return withDay({
        action: 'status_change', kind: parsed.kind, company: match.company, role: match.roleTitle || parsed.role,
        status: parsed.status, applicationId: match._id, state: 'pending', confidence: parsed.confidence,
        auto: autoOn() && hit.score >= AUTO_MIN_MATCH_SCORE
      });
    }
    // Interview/rejection/offer mail about a job that was never tracked: add it.
    return withDay({ action: 'new_application', kind: parsed.kind, company: parsed.company, role: parsed.role, status: parsed.status, state: 'pending', confidence: parsed.confidence, auto: autoOn() && parsed.confidence === 'high' });
  } catch (err) {
    console.error('[tracker] could not build a suggestion:', err.message);
    return null;
  }
}

function pushHistory(app, status, by, mailId, note) {
  app.history.push({ at: new Date(), status, by, mailId: mailId || null, note: note || null });
}

// Applies a suggestion to the tracker. `mail` is the MailMessage document (owned by
// ownerId); `overrides` are the member's edits { company, role, status }; `auto` is
// true when nothing was confirmed by a person (the way back is kept on the mail).
// Returns { application } or { error }.
async function applySuggestion({ ownerId, mail, overrides = {}, auto = false }) {
  const sug = mail.suggestion;
  if (!sug || !sug.action || sug.state !== 'pending') return { error: 'no_suggestion' };

  const status = Application.STATUSES.includes(overrides.status) ? overrides.status : sug.status;
  const by = auto ? 'auto' : 'mail';
  let app;
  let undo = null;

  if (sug.action === 'status_change' && sug.applicationId) {
    app = await Application.findOne({ _id: sug.applicationId, candidateId: ownerId });
    if (!app) return { error: 'application_missing' };
    undo = { prevStatus: app.status, prevInterviewAt: app.interviewAt || null, created: false };
    app.status = status;
    pushHistory(app, status, by, mail._id, auto ? 'Updated automatically from an email' : null);
  } else {
    const company = String(overrides.company || sug.company || '').trim().slice(0, 120);
    if (!company) return { error: 'company_required' };
    app = new Application({
      candidateId: ownerId,
      company,
      roleTitle: String(overrides.role !== undefined ? overrides.role : (sug.role || '')).trim().slice(0, 160),
      status,
      appliedAt: sug.kind === 'application_received' ? mail.receivedAt : null,
      source: 'mail'
    });
    undo = { prevStatus: null, prevInterviewAt: null, created: true };
    pushHistory(app, status, auto ? 'auto' : 'created', mail._id, auto ? 'Added automatically from an email' : 'Added from an email');
  }

  // The interview date the email named, unless the member changed or cleared it.
  const day = overrides.interviewAt !== undefined
    ? overrides.interviewAt
    : (sug.interviewDay ? new Date(`${sug.interviewDay}T12:00:00Z`) : undefined);
  if (day !== undefined) app.interviewAt = day;

  const domain = employerDomain(mail.originalFromAddress || mail.fromAddress);
  if (domain && !app.senderDomain) app.senderDomain = domain;
  if (mail.messageIdHeader && !app.messageIds.includes(mail.messageIdHeader)) app.messageIds.push(mail.messageIdHeader);
  if (!app.mailIds.some((id) => String(id) === String(mail._id))) app.mailIds.push(mail._id);
  app.lastActivityAt = new Date();
  await app.save();

  mail.suggestion.state = auto ? 'auto' : 'accepted';
  mail.suggestion.applicationId = app._id;
  if (auto) {
    mail.suggestion.autoStatus = status;
    mail.suggestion.undoPrevStatus = undo.prevStatus;
    mail.suggestion.undoPrevInterviewAt = undo.prevInterviewAt;
    mail.suggestion.undoCreated = undo.created;
  }
  await mail.save();
  return { application: app };
}

// Applies a suggestion the member confirmed.
function acceptSuggestion({ ownerId, mail, overrides = {} }) {
  return applySuggestion({ ownerId, mail, overrides, auto: false });
}

// Applies a suggestion that was marked sure enough. Never throws: if it cannot be applied the
// suggestion simply stays pending for the member to confirm.
async function autoApply({ ownerId, mail }) {
  try {
    if (!mail || !mail.suggestion || !mail.suggestion.auto || !autoOn()) return { error: 'not_auto' };
    return await applySuggestion({ ownerId, mail, auto: true });
  } catch (err) {
    console.error('[tracker] automatic update failed, left as a suggestion:', err.message);
    return { error: 'failed' };
  }
}

// Undoes an automatic update. Edits the member made afterwards are never overwritten:
// if the entry changed since, they are asked to adjust it by hand instead.
async function undoAuto({ ownerId, mail }) {
  const sug = mail && mail.suggestion;
  if (!sug || sug.state !== 'auto' || !sug.applicationId) return { error: 'nothing_to_undo' };
  const app = await Application.findOne({ _id: sug.applicationId, candidateId: ownerId });
  if (!app) {
    mail.suggestion.state = 'undone';
    await mail.save();
    return { ok: true };
  }
  // Nothing may have happened to the entry after the automatic change: a later edit or update is
  // the member's (or a newer email's) work and is never overwritten.
  let at = -1;
  app.history.forEach((h, i) => { if (h.by === 'auto' && String(h.mailId) === String(mail._id)) at = i; });
  const touchedSince = at === -1 || at !== app.history.length - 1;
  if (sug.undoCreated) {
    const hasWork = Boolean(app.notes || app.jobUrl || app.jobDescription || app.resumeUsed);
    if (touchedSince || app.history.length > 1 || hasWork) return { error: 'changed_since' };
    await Application.deleteOne({ _id: app._id, candidateId: ownerId });
  } else {
    if (touchedSince || app.status !== sug.autoStatus) return { error: 'changed_since' };
    app.status = sug.undoPrevStatus || app.status;
    app.interviewAt = sug.undoPrevInterviewAt || null;
    pushHistory(app, app.status, 'you', mail._id, 'Undid an automatic update');
    app.lastActivityAt = new Date();
    await app.save();
  }
  mail.suggestion.state = 'undone';
  await mail.save();
  return { ok: true };
}

module.exports = { suggestFor, acceptSuggestion, autoApply, undoAuto, autoOn, RANK, AUTO_MIN_MATCH_SCORE };
