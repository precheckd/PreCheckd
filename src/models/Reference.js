// A written reference from a manager or coworker, left on the one-time confirm page for a job. It goes live only after
// staff approve it, and only recruiters who already have the candidate's profile (an accepted connection or an applicant)
// ever see it. The candidate can hide it; the manager can take it back. Deleted with the candidate's account.
const mongoose = require('mongoose');

const referenceSchema = new mongoose.Schema({
  candidateId: { type: mongoose.Schema.Types.ObjectId, ref: 'Candidate', required: true, index: true },
  caseId: { type: mongoose.Schema.Types.ObjectId, ref: 'VerificationCase', required: true, unique: true },
  employer: { type: String, default: '' },
  jobTitle: { type: String, default: '' },
  managerName: { type: String, required: true },
  managerTitle: { type: String, required: true },
  note: { type: String, required: true },
  personalEmail: { type: Boolean, default: false },   // the link went to a personal address, not a work one
  status: { type: String, enum: ['pending', 'approved', 'rejected', 'retracted'], default: 'pending', index: true },
  hiddenByCandidate: { type: Boolean, default: false },
  submittedAt: { type: Date, default: Date.now },
  reviewedAt: { type: Date, default: null },
  retractedAt: { type: Date, default: null }
}, { timestamps: true });

module.exports = mongoose.model('Reference', referenceSchema);
