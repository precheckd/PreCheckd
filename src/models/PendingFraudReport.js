const mongoose = require('mongoose');

// A report that has been filled in but not yet confirmed by its reporter. Nothing happens for a pending report:
// no notice to the reported address, no claim account, no checker count, no coupon. Clicking the link in the
// confirmation email (proves the reporter owns the address) turns it into a real FraudReport. Unconfirmed ones
// are deleted after 7 days, and confirmed ones go with them (the record only exists so a second click on the
// same link shows "already confirmed").
const pendingFraudReportSchema = new mongoose.Schema({
  token: { type: String, required: true, unique: true, index: true },
  reporterEmail: { type: String, required: true, trim: true, lowercase: true },
  reportedEmail: { type: String, required: true, trim: true, lowercase: true },
  reasonCategory: {
    type: String,
    enum: ['payment-request', 'sensitive-info-request', 'impersonation', 'ghosting', 'other'],
    required: true,
  },
  description: { type: String, trim: true, default: '' },
  evidenceScreenshotUrl: { type: String },
  ipAddress: { type: String },
  confirmedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now, expires: 7 * 24 * 60 * 60 },
});

module.exports = mongoose.model('PendingFraudReport', pendingFraudReportSchema);
