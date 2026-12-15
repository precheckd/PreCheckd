// Kent's notes on a subreddit's rules, handed to the draft writer so replies follow them.
const mongoose = require('mongoose');
module.exports = mongoose.model('SubredditNote', new mongoose.Schema({
  name: { type: String, required: true, unique: true, lowercase: true, trim: true },
  notes: { type: String, default: '' }
}, { timestamps: true }));
