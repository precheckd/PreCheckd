// Manager references. The manager writes a short note on the confirm page (same one-time link as the job check);
// staff approve it; then recruiters with access to the candidate's profile see it with the manager's name and title.
// It is never part of "verified". Rules (Kent, Dec 14): staff review first, name and title shown, never public,
// candidate may hide it, manager may take it back, contact details in the note are refused.
const crypto = require('crypto');
const Reference = require('../models/Reference');
const { scanText } = require('../utils/textScan');

const NOTE_MAX = 500;
const CONTACT_CODES = ['email', 'phone', 'link', 'off_platform'];
const clip = (v, n) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, n);

const sig = (id) => crypto.createHmac('sha256', (process.env.SESSION_SECRET || 'dev-secret-key') + ':retract-reference').update(String(id)).digest('base64url').slice(0, 32);
const retractToken = (ref) => `${ref._id}.${sig(ref._id)}`;
const retractUrlFor = (ref) => `${process.env.APP_BASE_URL || 'https://precheckd.com'}/confirm-job/retract/${retractToken(ref)}`;
function idFromToken(token) {
  const [id, s] = String(token || '').split('.');
  if (!/^[0-9a-f]{24}$/.test(id || '') || !s) return null;
  const want = Buffer.from(sig(id)); const got = Buffer.from(s);
  return want.length === got.length && crypto.timingSafeEqual(want, got) ? id : null;
}

// Checks what the manager typed. Returns { error } or { name, title, note }.
function check({ name, title, note }) {
  const n = clip(name, 100), t = clip(title, 100), text = clip(note, NOTE_MAX);
  if (!text) return { empty: true };
  if (!n || !t) return { error: 'To add a reference, please give your name and your job title.' };
  const bad = scanText(text).find((m) => CONTACT_CODES.includes(m.code));
  if (bad) return { error: 'Please leave phone numbers, email addresses and links out of the note.' };
  return { name: n, title: t, note: text };
}

// Saves a pending reference for a confirmed job case. `personalEmail` says the link went to a free-mail address.
async function submit(c, { name, title, note }, { personalEmail = false } = {}) {
  return Reference.findOneAndUpdate(
    { caseId: c._id },
    { $set: { candidateId: c.candidateId, employer: c.subject, jobTitle: c.detail, managerName: name, managerTitle: title, note, personalEmail, status: 'pending', hiddenByCandidate: false, submittedAt: new Date(), reviewedAt: null, retractedAt: null } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
}

// What a recruiter with access sees: approved, not hidden by the candidate, not taken back.
async function approvedFor(candidateId) {
  const rows = await Reference.find({ candidateId, status: 'approved', hiddenByCandidate: false }).sort({ submittedAt: -1 });
  return rows.map((r) => ({ managerName: r.managerName, managerTitle: r.managerTitle, employer: r.employer, jobTitle: r.jobTitle, note: r.note, personalEmail: r.personalEmail }));
}

const forCandidate = (candidateId) => Reference.find({ candidateId, status: { $in: ['pending', 'approved'] } }).sort({ submittedAt: -1 });
const pendingQueue = () => Reference.find({ status: 'pending' }).sort({ submittedAt: 1 });
const pendingCount = () => Reference.countDocuments({ status: 'pending' });

async function review(id, decision) {
  const r = await Reference.findById(id);
  if (!r || r.status !== 'pending') return null;
  r.status = decision === 'approve' ? 'approved' : 'rejected';
  r.reviewedAt = new Date();
  await r.save();
  return r;
}

async function setHidden(candidateId, id, hidden) {
  const r = await Reference.findById(id);
  if (!r || String(r.candidateId) !== String(candidateId)) return null;
  r.hiddenByCandidate = Boolean(hidden);
  await r.save();
  return r;
}

async function retract(token) {
  const id = idFromToken(token);
  if (!id) return null;
  const r = await Reference.findById(id);
  if (!r) return null;
  if (r.status !== 'retracted') { r.status = 'retracted'; r.retractedAt = new Date(); await r.save(); }
  return r;
}

module.exports = { NOTE_MAX, check, submit, approvedFor, forCandidate, pendingQueue, pendingCount, review, setHidden, retract, retractUrlFor, retractToken, idFromToken };
