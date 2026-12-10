// Extending a posting past its close date (Kent's rules, Dec 10 2026; see content/extensionReasons.js).
//  - Every posting runs 60 days (urgent hires may pick a shorter window).
//  - 10 days before a close date the recruiter gets a check-in email (not for postings open under 20 days).
//  - The first extension is automatic: pick a reason, +60 days. Every later one waits for staff approval.
//  - Staff see postings that have already been extended in a review queue with the activity snapshot, and approve or deny.
const JobPosting = require('../models/JobPosting');
const Recruiter = require('../models/Recruiter');
const JobApplication = require('../models/JobApplication');
const FinalistTest = require('../models/FinalistTest');
const { ACTIVE } = require('./jobApplications');
const { endOfDayNewYork } = require('./postingValidation');
const { scanFields } = require('../utils/textScan');
const { notify } = require('./notifications');
const rules = require('../content/extensionReasons');

const DAY = 86400000;
const nyYmd = (d) => {
  const [y, mo, day] = new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).split('-').map(Number);
  return { y, mo, d: day };
};

// 23:59:59 New York time, `days` calendar days after the New York day of `from`.
function endOfDayPlus(from, days) {
  const p = nyYmd(from);
  const t = new Date(Date.UTC(p.y, p.mo - 1, p.d + days));
  return endOfDayNewYork({ y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() });
}

const daysLeftOf = (p, now) => Math.ceil((new Date(p.closeDate).getTime() - now.getTime()) / DAY);
// When the current window began: the last extension, or the day it was first posted.
const windowStart = (p) => (p.extensions && p.extensions.length ? p.extensions[p.extensions.length - 1].at : p.createdAt);
const windowDays = (p) => Math.round((new Date(p.closeDate).getTime() - new Date(windowStart(p)).getTime()) / DAY);

// Is the check-in email due? Once per close date, within 10 days of it, and never for a short posting.
function checkInDue(p, now = new Date()) {
  if (p.status !== 'open') return false;
  const left = daysLeftOf(p, now);
  if (left > rules.CHECKIN_DAYS_BEFORE || left < 1) return false;
  if (windowDays(p) < rules.CHECKIN_MIN_WINDOW_DAYS) return false;
  const sent = p.checkIn && p.checkIn.sentForClose;
  return !(sent && new Date(sent).getTime() === new Date(p.closeDate).getTime());
}

function validateExtension(body) {
  const errors = {};
  const b = body || {};
  const reason = String(b.reason || '');
  const note = String(b.reasonNote || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!rules.EXTENSION_REASONS.some((r) => r.code === reason)) errors.reason = 'Choose the reason you need more time.';
  if (reason === 'other' && note.length < 5) errors.reasonNote = 'Explain in a few words.';
  if (note) {
    const scan = scanFields({ reasonNote: note }).reasonNote;
    if (scan && scan.length && !errors.reasonNote) errors.reasonNote = scan[0].message;
  }
  return { errors, value: { reason, reasonNote: note } };
}

async function applyExtension(posting, { reason, reasonNote = '', kind, now = new Date() }) {
  const passed = posting.status === 'awaiting_outcome' || new Date(posting.closeDate).getTime() < now.getTime();
  const closeBefore = posting.closeDate;
  const closeAfter = endOfDayPlus(passed ? now : posting.closeDate, rules.EXTENSION_DAYS);
  posting.extensions = [...(posting.extensions || []), { at: now, reason, reasonNote, kind, closeBefore, closeAfter }];
  posting.closeDate = closeAfter;
  if (posting.status === 'awaiting_outcome') { posting.status = 'open'; posting.awaitingOutcomeAt = null; }
  posting.closeRemindersSent = [];
  posting.extensionRequest = { status: null, reason: null, reasonNote: '', requestedAt: null, decidedAt: null, denyReason: null, denyText: '' };
  await posting.save();
  try {
    await notify('recruiter', posting.recruiterId, 'job_extended', `${posting.title} is extended. It now closes ${new Date(closeAfter).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' })}.`.slice(0, 200), `/recruiter-jobs/${posting._id}`);
  } catch (e) { console.error('Extension notice failed:', e.message); }
  return posting;
}

// A recruiter asks for more time. First extension: applied at once. Later ones: wait for staff.
// Returns { applied } | { pending } | { error: 'not_extendable' | 'too_early' | 'already_pending' | 'denied' }.
async function requestExtension(posting, value, { now = new Date() } = {}) {
  if (!['open', 'awaiting_outcome'].includes(posting.status)) return { error: 'not_extendable' };
  if (posting.status === 'open' && daysLeftOf(posting, now) > rules.CHECKIN_DAYS_BEFORE) return { error: 'too_early' };
  const req = posting.extensionRequest || {};
  if (req.status === 'pending') return { error: 'already_pending' };
  if (req.status === 'denied') return { error: 'denied' };
  if (!posting.extensions || !posting.extensions.length) {
    await applyExtension(posting, { reason: value.reason, reasonNote: value.reasonNote, kind: 'auto', now });
    return { applied: true };
  }
  posting.extensionRequest = { status: 'pending', reason: value.reason, reasonNote: value.reasonNote, requestedAt: now, decidedAt: null, denyReason: null, denyText: '' };
  await posting.save();
  return { pending: true };
}

async function approveExtension(posting, { now = new Date() } = {}) {
  const req = posting.extensionRequest || {};
  if (req.status !== 'pending') return { error: 'not_pending' };
  await applyExtension(posting, { reason: req.reason, reasonNote: req.reasonNote, kind: 'approved', now });
  return { applied: true };
}

// Staff say no. `denyText` is what the recruiter reads; the "no activity" reason has its own wording.
async function denyExtension(posting, { denyReason, denyNote = '', now = new Date() }) {
  const req = posting.extensionRequest || {};
  if (req.status !== 'pending') return { error: 'not_pending' };
  const found = rules.DENY_REASONS.find((r) => r.code === denyReason);
  if (!found) return { error: 'bad_reason' };
  const note = String(denyNote || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  const text = found.code === 'other' ? note : found.text;
  if (!text) return { error: 'need_text' };
  posting.extensionRequest = { ...(posting.extensionRequest.toObject ? posting.extensionRequest.toObject() : posting.extensionRequest), status: 'denied', decidedAt: now, denyReason: found.code, denyText: text };
  await posting.save();
  try {
    await notify('recruiter', posting.recruiterId, 'job_extension_denied', `${posting.title} cannot be extended. ${text}`.slice(0, 200), `/recruiter-jobs/${posting._id}`);
  } catch (e) { console.error('Denial notice failed:', e.message); }
  return { denied: true, text };
}

// What has happened on a posting since its current window began (or the given date).
async function activitySnapshot(posting, { since } = {}) {
  const from = new Date(since || windowStart(posting));
  const jobId = posting._id;
  const [totalApplicants, active, applicantsSince, testsSince, finalistsSince, movesSince] = await Promise.all([
    JobApplication.countDocuments({ jobId }),
    JobApplication.countDocuments({ jobId, status: { $in: ACTIVE } }),
    JobApplication.countDocuments({ jobId, appliedAt: { $gte: from } }),
    JobApplication.countDocuments({ jobId, 'roleTestResult.takenAt': { $gte: from } }),
    FinalistTest.countDocuments({ jobId, sentAt: { $gte: from } }),
    JobApplication.countDocuments({ jobId, stageChangedAt: { $gte: from } }),
  ]);
  return { since: from, totalApplicants, active, applicantsSince, testsSince, finalistsSince, movesSince,
    anyActivity: Boolean(applicantsSince || testsSince || finalistsSince || movesSince) };
}

// Staff queue: every posting waiting on a decision, plus extended postings in their last 10 days (watching).
async function reviewQueue({ now = new Date() } = {}) {
  const list = await JobPosting.find({ status: { $in: ['open', 'awaiting_outcome'] }, $or: [{ 'extensionRequest.status': 'pending' }, { 'extensions.0': { $exists: true } }] });
  const rows = [];
  for (const p of list) {
    const pending = p.extensionRequest && p.extensionRequest.status === 'pending';
    const left = daysLeftOf(p, now);
    const watching = !pending && p.status === 'open' && left <= rules.CHECKIN_DAYS_BEFORE && left >= 1;
    if (!pending && !watching) continue;
    const rec = await Recruiter.findById(p.recruiterId);
    rows.push({ posting: p, pending, daysLeft: left, snapshot: await activitySnapshot(p), recruiter: rec ? `${rec.firstName || ''} ${rec.lastName || ''} (${rec.email || ''})`.trim() : String(p.recruiterId) });
  }
  return rows.sort((a, b) => (b.pending ? 1 : 0) - (a.pending ? 1 : 0) || a.daysLeft - b.daysLeft);
}

async function pendingCount() {
  return JobPosting.countDocuments({ status: { $in: ['open', 'awaiting_outcome'] }, 'extensionRequest.status': 'pending' });
}

const reasonLabel = (code) => (rules.EXTENSION_REASONS.find((r) => r.code === code) || {}).label || code;

// What candidates see on an extended posting. Null when it was never extended.
function publicSummary(p, now = new Date()) {
  const ext = p.extensions || [];
  if (!ext.length) return null;
  const last = ext[ext.length - 1];
  const ageDays = Math.max(1, Math.round((now.getTime() - new Date(p.createdAt).getTime()) / DAY));
  const why = last.reason === 'other' ? (last.reasonNote || 'Other') : reasonLabel(last.reason);
  const times = ext.length === 1 ? 'once' : `${ext.length} times`;
  return { ageDays, count: ext.length, reason: why, line: `Open ${ageDays} days. Extended ${times}: ${why}.` };
}

module.exports = {
  windowDays, windowStart, daysLeftOf, endOfDayPlus, checkInDue, validateExtension, applyExtension, requestExtension,
  approveExtension, denyExtension, activitySnapshot, reviewQueue, pendingCount, publicSummary, reasonLabel,
};
