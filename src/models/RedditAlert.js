// One F5Bot match (a Reddit or other-site post or comment that mentions one of our keywords), kept so Kent can reply by hand.
// Nothing here posts anywhere. kind 'other' holds mail to the alert address that is not an alert (a forwarding confirmation, say).
const mongoose = require('mongoose');

const redditAlertSchema = new mongoose.Schema({
  dedupeKey: { type: String, required: true, unique: true },
  emailId: { type: String, default: '', index: true },
  source: { type: String, default: 'Reddit' },
  kind: { type: String, enum: ['post', 'comment', 'other'], default: 'post' },
  keyword: { type: String, default: '' },
  isBrand: { type: Boolean, default: false },
  subreddit: { type: String, default: '', index: true },
  title: { type: String, default: '' },
  url: { type: String, default: '' },
  author: { type: String, default: '' },
  snippet: { type: String, default: '' },
  rawText: { type: String, default: '' },          // only for kind 'other'
  status: { type: String, enum: ['new', 'drafted', 'posted', 'skipped', 'ignored', 'other', 'done'], default: 'new', index: true },
  relevance: { type: String, enum: ['', 'high', 'low', 'noise'], default: '' },
  replyTarget: { type: String, default: '' },        // 'post' | 'comment'
  why: { type: String, default: '' },
  needsContext: { type: Boolean, default: false },
  drafts: { type: [String], default: [] },
  draftedAt: { type: Date, default: null },
  handledAt: { type: Date, default: null },
  receivedAt: { type: Date, default: Date.now, index: true }
}, { timestamps: true });

module.exports = mongoose.model('RedditAlert', redditAlertSchema);
