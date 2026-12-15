// Manager references. The manager writes a short note on the confirm page (same one-time link as the job check);
// staff approve it; then recruiters with access to the candidate's profile see it with the manager's name and title.
// It is never part of "verified". Rules (Kent, Dec 14): staff review first, name and title shown, never public,
// candidate may hide it, manager may take it back, contact details in the note are refused.
const crypto = require('crypto');
const Reference = require('../models/Reference');
const ReferenceRequest = require('../models/ReferenceRequest');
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

// What a recruiter with access sees: approved, not hidden by the candidate, not taken back. Two kinds are merged:
// the note a job contact left on the confirm page (they also confirmed that job), and a reference the candidate asked
// anyone to write (written by someone the candidate named; PreCheckd does not verify who they are).
async function approvedFor(candidateId) {
  const [fromJobs, fromRequests] = await Promise.all([
    Reference.find({ candidateId, status: 'approved', hiddenByCandidate: false }).sort({ submittedAt: -1 }),
    ReferenceRequest.find({ candidateId, status: 'approved', hiddenByCandidate: false }).sort({ submittedAt: -1 })
  ]);
  const jobs = fromJobs.map((r) => ({
    kind: 'job', managerName: r.managerName, managerTitle: r.managerTitle, employer: r.employer, jobTitle: r.jobTitle,
    note: r.note, strength: '', growth: '', relationship: '', confirmedJob: true, personalEmail: r.personalEmail, at: r.submittedAt
  }));
  const asked = fromRequests.map((r) => ({
    kind: 'request', managerName: r.refName, managerTitle: r.refTitle, employer: r.refOrg, jobTitle: '',
    note: r.about, strength: r.strength, growth: r.growth, relationship: ReferenceRequest.RELATIONSHIP_LABELS[r.relationship] || '',
    confirmedJob: false, personalEmail: r.freeMail, at: r.submittedAt
  }));
  // The ones from a person who also confirmed a job come first, then newest.
  return [...jobs, ...asked].sort((x, y) => (Number(y.confirmedJob) - Number(x.confirmedJob)) || (new Date(y.at || 0) - new Date(x.at || 0)));
}

const forCandidate = (candidateId) => Reference.find({ candidateId, status: { $in: ['pending', 'approved'] } }).sort({ submittedAt: -1 });
const pendingQueue = () => Reference.find({ status: 'pending' }).sort({ submittedAt: 1 });
const pendingCount = async () => (await Reference.countDocuments({ status: 'pending' })) + (await ReferenceRequest.countDocuments({ status: 'pending' }));

// Everything waiting for staff, oldest first, in one shape for the review page.
async function pendingItems() {
  const [jobs, asked] = await Promise.all([pendingQueue(), ReferenceRequest.find({ status: 'pending' }).sort({ submittedAt: 1 })]);
  const rows = [
    ...jobs.map((r) => ({ id: String(r._id), kind: 'job', candidateId: r.candidateId, employer: r.employer, jobTitle: r.jobTitle, name: r.managerName, title: r.managerTitle, org: r.employer, about: r.note, strength: '', growth: '', relationship: '', email: '', freeMail: r.personalEmail, submittedAt: r.submittedAt })),
    ...asked.map((r) => ({ id: String(r._id), kind: 'request', candidateId: r.candidateId, employer: '', jobTitle: '', name: r.refName, title: r.refTitle, org: r.refOrg, about: r.about, strength: r.strength, growth: r.growth, relationship: ReferenceRequest.RELATIONSHIP_LABELS[r.relationship] || '', email: r.toEmail, freeMail: r.freeMail, submittedAt: r.submittedAt }))
  ];
  return rows.sort((x, y) => new Date(x.submittedAt || 0) - new Date(y.submittedAt || 0));
}

async function review(id, decision) {
  const r = (await Reference.findById(id)) || (await ReferenceRequest.findById(id));
  if (!r || r.status !== 'pending') return null;
  r.status = decision === 'approve' ? 'approved' : 'rejected';
  r.reviewedAt = new Date();
  await r.save();
  return r;
}

async function setHidden(candidateId, id, hidden) {
  const r = (await Reference.findById(id)) || (await ReferenceRequest.findById(id));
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

module.exports = { NOTE_MAX, check, submit, approvedFor, forCandidate, pendingQueue, pendingItems, pendingCount, review, setHidden, retract, retractUrlFor, retractToken, idFromToken };
