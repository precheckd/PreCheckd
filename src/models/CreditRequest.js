const mongoose = require('mongoose');

// Someone asking for more test credits: a candidate (skill tests) or, since Dec 7, a recruiter (job title tests; packs are no
// longer sold, Kent grants extra credits by hand). One open request per person at a time; staff decide by hand and can add a
// note that the person sees. Granted credits go to Candidate.creditBonusGranted or Recruiter billing.testCreditsGranted.
const creditRequestSchema = new mongoose.Schema({
  candidateId: { type: mongoose.Schema.Types.ObjectId, ref: 'Candidate', default: null, index: true },
  recruiterId: { type: mongoose.Schema.Types.ObjectId, ref: 'Recruiter', default: null, index: true },
  amount: { type: Number, required: true, min: 1, max: 10 },
  reason: { type: String, required: true, maxlength: 500 },
  status: { type: String, enum: ['open', 'approved', 'declined'], default: 'open', index: true },
  grantedAmount: { type: Number, default: 0 },
  staffNote: { type: String, default: '', maxlength: 500 },
  decidedAt: { type: Date, default: null }
}, { timestamps: true });

creditRequestSchema.pre('validate', function (next) {
  if (Boolean(this.candidateId) === Boolean(this.recruiterId)) return next(new Error('A credit request belongs to a candidate or a recruiter, not both.'));
  next();
});

module.exports = mongoose.model('CreditRequest', creditRequestSchema);
