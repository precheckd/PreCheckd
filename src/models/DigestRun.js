const mongoose = require('mongoose');

// One row per scheduled email per day, so a daily email goes out once even if the timer fires twice or the server
// restarts. The unique index is the lock: the second insert for the same day fails and the job stops.
const digestRunSchema = new mongoose.Schema({
  key: { type: String, required: true },
  day: { type: String, required: true }, // YYYY-MM-DD, Eastern time
  sentAt: { type: Date, default: Date.now },
});
digestRunSchema.index({ key: 1, day: 1 }, { unique: true });

module.exports = mongoose.model('DigestRun', digestRunSchema);
