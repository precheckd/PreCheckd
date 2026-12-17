const mongoose = require('mongoose');

// A message received at a PreCheckd address, stored so the owner can read it
// inside PreCheckd (roadmap #5: the internal inbox). One row per
// (received email, recipient alias). Built generic on purpose: `namespace`
// covers candidates now and recruiters later (#4), and `direction` leaves room
// for replies sent from the site.
//
// Bodies are stored as plain text only (HTML is never kept or rendered), capped
// in length. Attachments are recorded by name/size only; the files themselves
// are not stored.
const mailMessageSchema = new mongoose.Schema({
  namespace: { type: String, enum: ['candidate', 'recruiter'], required: true },
  ownerId: { type: mongoose.Schema.Types.ObjectId, required: true },
  aliasId: { type: mongoose.Schema.Types.ObjectId, ref: 'MailAlias', default: null },
  direction: { type: String, enum: ['in', 'out'], default: 'in' },
  emailId: { type: String, default: null },          // Resend's id for the received email
  fromAddress: { type: String, default: null },
  fromName: { type: String, default: null },
  subject: { type: String, default: '' },
  textBody: { type: String, default: '' },
  bodyTruncated: { type: Boolean, default: false },
  attachments: [{ _id: false, filename: String, contentType: String, size: Number }],

  // verified_recruiter: sender is a fully verified PreCheckd recruiter AND the
  // mail passed sender authentication (candidates' mail). For recruiters' mail:
  // verified_candidate = a fully verified candidate account, member_candidate =
  // a registered candidate account that is not fully verified, both only when the
  // mail passed authentication. Anything else is unverified.
  senderCheck: { type: String, enum: ['verified_recruiter', 'verified_candidate', 'member_candidate', 'unverified'], default: 'unverified' },
  recruiterName: { type: String, default: null },
  // How many different people have reported this sender to PreCheckd (set when
  // the mail arrives; only candidate mail). The message is still delivered.
  senderReportCount: { type: Number, default: 0 },
  // Candidate mail only: the mail passed sender authentication (SPF/DKIM), so its From address is real. Only these
  // senders can be invited to get verified.
  authenticated: { type: Boolean, default: false },
  // Set when the member pressed "Ask them to get verified" and we sent that sender an invitation.
  verifyInviteSentAt: { type: Date, default: null },
  senderReported: { type: Boolean, default: false },
  // Flagged mail (the mail provider's spam verdict) is kept out of the main
  // list and shown in a collapsed group.
  flagged: { type: Boolean, default: false },
  flagReason: { type: String, default: null },

  // Where a reply should go and the headers that keep it in the same thread.
  // Many application systems send from a no-reply address and set a separate
  // Reply-To, so the reply target is replyTo, falling back to fromAddress.
  replyTo: { type: String, default: null },
  messageIdHeader: { type: String, default: null },
  referencesHeader: { type: String, default: null },

  inReplyToHeader: { type: String, default: null },

  // Recruiter mail only: the sender is someone this recruiter sent an outreach
  // email to (roadmap #4), so this is most likely their reply.
  outreachReply: { type: Boolean, default: false },

  // Candidate mail only: a first message the candidate wrote to someone outside
  // PreCheckd (not a reply). The recipient's choices from the email's link are
  // kept here so a member cannot keep writing to someone who said no.
  composed: { type: Boolean, default: false },
  recipientAction: { type: String, enum: ['not_interested', 'stop_all', 'scam_report', null], default: null },
  recipientActionAt: { type: Date, default: null },
  reportReviewed: { type: Boolean, default: false },

  // Set when the member forwarded a message from their own registered address:
  // the original sender found inside the forward (the tracker reads that
  // message, and Mail shows "Forwarded by you").
  originalFromAddress: { type: String, default: null },
  originalFromName: { type: String, default: null },

  // A tracker suggestion read from this message by the rules in
  // utils/applicationParser.js. Only a suggestion: nothing changes until the
  // member confirms it.
  //   new_application: add an entry (company, role, status)
  //   status_change:   move the matched entry (applicationId) to `status`
  suggestion: {
    action: { type: String, enum: ['new_application', 'status_change'] },
    kind: { type: String },
    company: { type: String, default: null },
    role: { type: String, default: null },
    status: { type: String },
    interviewDay: { type: String, default: null },   // 'YYYY-MM-DD' read from an interview request
    applicationId: { type: mongoose.Schema.Types.ObjectId, default: null },
    // No default: a message with no suggestion must have no suggestion.state
    // (a default here made every message look like it had a pending one).
    state: { type: String, enum: ['pending', 'accepted', 'dismissed', 'auto', 'undone'] },
    // How sure the reading was, and whether it is sure enough to apply by itself.
    confidence: { type: String, default: null },
    auto: { type: Boolean, default: false },
    // Kept when a suggestion was applied automatically, so the member can undo it.
    undoPrevStatus: { type: String, default: null },
    undoPrevInterviewAt: { type: Date, default: null },
    undoCreated: { type: Boolean, default: false },
    autoStatus: { type: String, default: null },
    _id: false
  },

  // direction 'out' (a reply sent from the site): who it went to and which
  // received message it answers. receivedAt doubles as the sent time.
  toAddress: { type: String, default: null },
  inReplyToMailId: { type: mongoose.Schema.Types.ObjectId, default: null },

  readAt: { type: Date, default: null },
  // Soft delete: hidden at once, and MongoDB removes the row ~30 days later
  // (TTL index below). A row with deletedAt = null is never expired.
  deletedAt: { type: Date, default: null },
  receivedAt: { type: Date, default: Date.now },
  // Sample rows from scripts/seed-demo-mail.js, removable in one command.
  isDemo: { type: Boolean, default: false }
}, { timestamps: true });

mailMessageSchema.index({ deletedAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });
mailMessageSchema.index({ inReplyToMailId: 1 });
mailMessageSchema.index({ namespace: 1, ownerId: 1, receivedAt: -1 });
mailMessageSchema.index({ namespace: 1, ownerId: 1, readAt: 1 });
// A retried webhook never stores the same message twice. Demo rows have no
// emailId, which the partial filter leaves out.
mailMessageSchema.index(
  { emailId: 1, aliasId: 1 },
  { unique: true, partialFilterExpression: { emailId: { $type: 'string' } } }
);

module.exports = mongoose.model('MailMessage', mailMessageSchema);
