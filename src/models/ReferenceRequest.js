// A reference a candidate asked someone to write (anyone they have worked with), separate from the job-verification flow.
// The person gets one emailed link; the link carries a random token and only its hash is stored. What they write waits for
// staff review, then recruiters who already have the candidate's profile can see it, labeled as written by someone the
// candidate named (PreCheckd does not verify who they are). The candidate can hide it; the writer can take it back or
// ask never to be emailed again (declined + optOutAll). Deleted with the candidate's account.
const mongoose = require('mongoose');

const RELATIONSHIPS = ['manager', 'coworker', 'client', 'teacher', 'other'];
const RELATIONSHIP_LABELS = { manager: 'Manager', coworker: 'Coworker', client: 'Client', teacher: 'Professor or teacher', other: 'Other' };

const referenceRequestSchema = new mongoose.Schema({
  candidateId: { type: mongoose.Schema.Types.ObjectId, ref: 'Candidate', required: true, index: true },
  // Who was asked (set by the candidate)
  toName: { type: String, required: true },
  toEmail: { type: String, required: true, lowercase: true, trim: true, index: true },
  relationship: { type: String, enum: RELATIONSHIPS, required: true },
  message: { type: String, default: '' },
  tokenHash: { type: String, required: true, unique: true },
  expiresAt: { type: Date, required: true },
  sentAt: { type: Date, default: null },
  reminderSentAt: { type: Date, default: null },
  // requested = waiting for them; pending = written, waiting for staff; approved/rejected = staff decision;
  // retracted = taken back by the writer; declined = the writer said no and asked for no more emails; cancelled = the candidate withdrew it
  status: { type: String, enum: ['requested', 'pending', 'approved', 'rejected', 'retracted', 'declined', 'cancelled'], default: 'requested', index: true },
  optOutAll: { type: Boolean, default: false },
  // What the writer wrote
  refName: { type: String, default: '' },
  refTitle: { type: String, default: '' },
  refOrg: { type: String, default: '' },
  about: { type: String, default: '' },      // how they know them and what it is like to work with them
  strength: { type: String, default: '' },
  growth: { type: String, default: '' },     // optional
  freeMail: { type: Boolean, default: false },
  hiddenByCandidate: { type: Boolean, default: false },
  submittedAt: { type: Date, default: null },
  reviewedAt: { type: Date, default: null },
  retractedAt: { type: Date, default: null }
}, { timestamps: true });

referenceRequestSchema.index({ candidateId: 1, createdAt: -1 });

module.exports = mongoose.model('ReferenceRequest', referenceRequestSchema);
module.exports.RELATIONSHIPS = RELATIONSHIPS;
module.exports.RELATIONSHIP_LABELS = RELATIONSHIP_LABELS;
