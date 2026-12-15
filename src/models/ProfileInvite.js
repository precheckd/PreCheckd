const mongoose = require('mongoose');

// A candidate's invitation to one recruiter: "see my profile and message me." The recruiter gets one emailed link (only its
// hash is stored). Joining through it makes the recruiter a free "viewer" (or adds the candidate to an existing recruiter's
// list). Rules and wording live in services/profileInvites.js.
const schema = new mongoose.Schema({
  candidateId: { type: mongoose.Schema.Types.ObjectId, ref: 'Candidate', required: true, index: true },
  toName: { type: String, required: true, trim: true, maxlength: 100 },
  toEmail: { type: String, required: true, trim: true, lowercase: true, maxlength: 200, index: true },
  message: { type: String, default: '', maxlength: 300 },
  tokenHash: { type: String, required: true, unique: true },
  // sent: waiting. joined: the recruiter used it. cancelled: the candidate took it back. stopped: the recruiter asked
  // never to be emailed by PreCheckd about invitations again.
  status: { type: String, enum: ['sent', 'joined', 'cancelled', 'stopped'], default: 'sent' },
  // Set for everything ever sent to this address once they ask us to stop.
  optOutAll: { type: Boolean, default: false },
  recruiterId: { type: mongoose.Schema.Types.ObjectId, ref: 'Recruiter', default: null },
  existingAccount: { type: Boolean, default: false },
  sentAt: { type: Date, default: null },
  joinedAt: { type: Date, default: null },
  expiresAt: { type: Date, required: true },
  createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('ProfileInvite', schema);
