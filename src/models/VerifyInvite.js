const mongoose = require('mongoose');

// One "get verified" invitation sent to an unverified sender because a candidate pressed "Ask them to get verified" on
// that sender's email. It is the send log (once per address per 30 days, a few per company domain, daily caps) and what
// the invitation's own opt-out link points at. The candidate is stored only for the per-candidate daily cap; the email
// never names them.
const verifyInviteSchema = new mongoose.Schema({
  candidateId: { type: mongoose.Schema.Types.ObjectId, ref: 'Candidate', required: true, index: true },
  messageId: { type: mongoose.Schema.Types.ObjectId, ref: 'MailMessage', default: null },
  toEmail: { type: String, required: true, lowercase: true, trim: true },
  toDomain: { type: String, required: true, lowercase: true, trim: true },
  status: { type: String, enum: ['sent', 'failed'], default: 'failed' },
  emailId: { type: String, default: null },
  stoppedAt: { type: Date, default: null }, // the recipient used the opt-out link
  sentAt: { type: Date, default: null }
}, { timestamps: true });

verifyInviteSchema.index({ toEmail: 1, sentAt: -1 });
verifyInviteSchema.index({ toDomain: 1, sentAt: -1 });
verifyInviteSchema.index({ sentAt: -1 });

module.exports = mongoose.model('VerifyInvite', verifyInviteSchema);
