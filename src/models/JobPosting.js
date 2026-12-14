const mongoose = require('mongoose');
const { EDUCATION_LEVELS, CLEARANCE_OPTIONS } = require('../content/postingOptions');

// One job posting by an agency recruiter (see docs/job-board-spec.md). Everything is a fixed choice except
// the description text. The street address is private: candidates see city and state only.
const skillReqSchema = new mongoose.Schema({
  key: { type: String, required: true },
  label: { type: String, required: true },
  minLevel: { type: String, enum: [null, 'Foundational', 'Intermediate', 'Advanced', 'Expert'], default: null }, // null = no minimum
}, { _id: false });

const certSchema = new mongoose.Schema({
  catalogId: { type: String, required: true },
  label: { type: String, required: true },
}, { _id: false });

const certGroupSchema = new mongoose.Schema({ certs: { type: [certSchema], default: [] } }, { _id: false });

const jobPostingSchema = new mongoose.Schema({
  recruiterId: { type: mongoose.Schema.Types.ObjectId, ref: 'Recruiter', required: true, index: true },
  // open: taking applications. awaiting_outcome: close date passed, recruiter owes an outcome (step 7).
  // closed: finished. removed: taken down by staff (for example false pay information).
  status: { type: String, enum: ['open', 'awaiting_outcome', 'closed', 'removed'], default: 'open', index: true },
  // Where applicants apply. 'precheckd' = a listing here. 'external' = a job posted elsewhere that uses PreCheckd only
  // to pre-qualify applicants (a later paid service; modelled now so it needs no migration).
  source: { type: String, enum: ['precheckd', 'external'], default: 'precheckd' },
  externalUrl: { type: String, default: null },

  // Basics
  nickname: { type: String, default: '', maxlength: 60 },           // recruiter-only label, never shown to candidates
  titleId: { type: String, required: true },
  title: { type: String, required: true },                          // snapshot of the catalog title
  skills: { type: [skillReqSchema], default: [] },
  // Custom test (Junior..Expert postings): staff generate it in CoderByte from the job description and attach its id.
  customTestAssessmentId: { type: String, default: null },
  customTestRequestedAt: { type: Date, default: null },
  customTestDismissedAt: { type: Date, default: null },   // staff chose not to build a test for this posting (e.g. a test job)
  // Finalist (second-stage) tests: exactly 3 of the 5 general topics (content/finalistTopics.js), or none for no
  // finalist stage. Locked once the first finalist invite is sent. finalistAutoReject is OFF unless the recruiter
  // turns it on; by default a person (the recruiter) decides about anyone who does not finish.
  finalistTopics: { type: [String], default: [] },
  finalistAutoReject: { type: Boolean, default: false },
  seniorityLabel: { type: String, required: true },                // derived from the skill levels, never typed
  hiringCompany: { type: String, required: true, maxlength: 100 },
  companyWebsite: { type: String, default: '', maxlength: 120 },
  companyDomain: { type: String, default: '', maxlength: 100 },
  authorizedToRecruit: { type: Boolean, required: true },
  employmentType: { type: String, enum: ['full_time', 'part_time', 'contract', 'temp', 'internship'], required: true },
  contractLength: { type: String, default: '', maxlength: 60 },
  openings: { type: Number, required: true, min: 1, max: 500 },

  // Where and how
  arrangement: { type: String, enum: ['onsite', 'hybrid', 'remote', 'remote_in_area'], required: true },
  inOfficeDays: { type: Number, default: null, min: 1, max: 4 },
  areaReason: { type: String, enum: [null, 'states', 'radius'], default: null },   // Remote in Area only
  address: { type: String, default: '', maxlength: 200 },           // PRIVATE: never shown to candidates
  areaRule: {                                                      // what the apply gate checks (see utils/geo.js)
    point: { type: [Number], default: undefined },                  // [lng, lat]
    radiusMiles: { type: Number, default: undefined },
    states: { type: [String], default: undefined },
  },
  areaLabel: { type: String, default: '' },                         // "NY, NJ and CT" / "within 50 miles of Boston, MA"
  displayCity: { type: String, default: '' },                       // public
  displayState: { type: String, default: '' },                      // public
  relocation: { type: Boolean, required: true },
  travel: { type: String, enum: ['none', 'occasional', 'up_to_25', 'up_to_50', 'over_50'], required: true },
  shift: { type: String, enum: ['daytime', 'evenings', 'overnight', 'rotating', 'flexible'], required: true },   // first of `shifts` (older postings only have this)
  shifts: { type: [String], default: [] },                                                                       // every shift the job covers; 'flexible' alone = any

  // Pay
  basePayType: { type: String, enum: ['salary', 'hourly'], required: true },
  baseMin: { type: Number, required: true, min: 0 },
  baseMax: { type: Number, required: true, min: 0 },
  commissionOnly: { type: Boolean, default: false },                // base pay is 0
  payBasis: { type: [String], default: [] },
  payCheck: { type: { soc: String, year: String, bandLow: Number, bandHigh: Number, position: { type: String, enum: ['below', 'within', 'above'] } }, default: null, _id: false }, // BLS comparison at posting time, for our own tracking
  commission: {
    minAnticipated: { type: Number, default: null },
    average: { type: Number, default: null },
  },
  bonus: { offered: { type: Boolean, default: false }, note: { type: String, default: '' } },
  equity: { offered: { type: Boolean, default: false }, note: { type: String, default: '' } },
  tips: { offered: { type: Boolean, default: false }, note: { type: String, default: '' } },
  benefits: { type: [String], default: [] },
  benefitsOther: { type: String, default: '', maxlength: 80 },
  noBenefits: { type: Boolean, default: false },
  goodFaithAt: { type: Date, required: true },                      // "this pay is what I actually expect to pay"
  commissionAckAt: { type: Date, default: null },                   // the commission warning, accepted

  // Requirements (all gate applications)
  education: { type: String, enum: [null, ...EDUCATION_LEVELS.map((l) => l.code)], default: null },
  certGroups: { type: [certGroupSchema], default: [] },
  clearance: { type: String, enum: [null, ...CLEARANCE_OPTIONS.map((c) => c.code)], default: null },
  startDate: { type: Date, required: true },                        // in-seat start (a calendar day, UTC midnight)
  startFirm: { type: Boolean, default: false },
  closeDate: { type: Date, required: true },                        // applications close (end of that day, New York)
  outcomeAckAt: { type: Date, default: null },                      // "I must record how this job ended"

  // Every posting runs 60 days unless the recruiter marks it an urgent hire and picks a shorter close date.
  urgent: { type: Boolean, default: false },
  // Extensions past the close date (services/postingExtension.js). The first is automatic; later ones need staff approval.
  extensions: {
    type: [{
      at: { type: Date, required: true },
      reason: { type: String, required: true },
      reasonNote: { type: String, default: '', maxlength: 300 },
      kind: { type: String, enum: ['auto', 'approved'], required: true },
      closeBefore: { type: Date, required: true },
      closeAfter: { type: Date, required: true },
      _id: false,
    }],
    default: [],
  },
  // A request for a second (or later) extension, waiting for staff. A denial is kept so the recruiter can see why.
  extensionRequest: {
    status: { type: String, enum: [null, 'pending', 'denied'], default: null },
    reason: { type: String, default: null },
    reasonNote: { type: String, default: '', maxlength: 300 },
    requestedAt: { type: Date, default: null },
    decidedAt: { type: Date, default: null },
    denyReason: { type: String, default: null },
    denyText: { type: String, default: '', maxlength: 400 },
  },
  // The check-in email (10 days before a close date): which close date it was sent for, so it goes out once per window.
  checkIn: { sentForClose: { type: Date, default: null }, sentAt: { type: Date, default: null } },
  requirementsAttestedAt: { type: Date, required: true },           // "these requirements are genuinely required and lawful"

  // Description
  summary: { type: String, required: true },
  responsibilities: { type: [String], default: [] },

  closedAt: { type: Date, default: null },

  // Optional: the recruiter lets PreCheckd share this job on its own LinkedIn. Staff pick which jobs to share
  // (admin /linkedin-shares) and mark them shared; nothing posts automatically.
  shareConsentAt: { type: Date, default: null },
  linkedInSharedAt: { type: Date, default: null },

  // How it ended (step 7). The close date moves an open posting to awaiting_outcome; the recruiter is gated until
  // an outcome is recorded (see services/postingOutcome.js and middleware/outcomeGate.js).
  awaitingOutcomeAt: { type: Date, default: null },
  closeRemindersSent: { type: [Number], default: [] },           // days-before reminders already sent (3, 1)
  lastOutcomeReminderAt: { type: Date, default: null },
  reviewFlag: { type: String, default: null },                    // staff attention: 'repost_after_cancel', 'hire_denied', 'no_outcome', 'new_company_domain'
  reviewClearedAt: { type: Date, default: null },
  outcome: {
    kind: { type: String, enum: [null, 'hired_precheckd', 'hired_elsewhere', 'not_filled', 'cancelled', 'no_outcome'], default: null },
    reason: { type: String, default: null },
    reasonNote: { type: String, default: '', maxlength: 300 },
    recordedAt: { type: Date, default: null },
    hires: {
      type: [{
        source: { type: String, enum: ['precheckd', 'elsewhere'], required: true },
        applicationId: { type: mongoose.Schema.Types.ObjectId, default: null },
        name: { type: String, default: '', maxlength: 80 },          // elsewhere hires only; never shown publicly
        workEmail: { type: String, default: '', maxlength: 120 },
        tokenHash: { type: String, default: null },
        status: { type: String, enum: ['confirmed', 'pending', 'denied', 'expired'], default: 'pending' },
        sentAt: { type: Date, default: null },
        respondedAt: { type: Date, default: null },
        // Hires made through PreCheckd: the recruiter's report counts as the recruiter's yes, and the hired candidate
        // answers from the emailed link (services/hireGift.js). giftStatus: 'granted' or the reason no gift was given.
        candidateId: { type: mongoose.Schema.Types.ObjectId, default: null },
        ackTokenHash: { type: String, default: null },
        ackSentAt: { type: Date, default: null },
        candidateAnswer: { type: String, enum: [null, 'yes', 'no'], default: null },
        candidateAnsweredAt: { type: Date, default: null },
        giftStatus: { type: String, default: null },
        _id: false,
      }],
      default: [],
    },
  },

  // Every save after the first, newest last: when, and which parts changed (kept to the last 30).
  editedAt: { type: Date, default: null },
  edits: { type: [{ at: { type: Date, required: true }, parts: { type: [String], default: [] }, _id: false }], default: [] },
}, { timestamps: true });

jobPostingSchema.index({ status: 1, closeDate: 1 });
jobPostingSchema.index({ hiringCompany: 1 });
jobPostingSchema.index({ 'outcome.hires.tokenHash': 1 }, { sparse: true });
jobPostingSchema.index({ 'outcome.hires.ackTokenHash': 1 }, { sparse: true });

// The shape services/applyGate.js reads (see its header comment).
const EDU_INDEX = Object.fromEntries(EDUCATION_LEVELS.map((l) => [l.code, l.index]));
const CLR_INDEX = Object.fromEntries(CLEARANCE_OPTIONS.map((c) => [c.code, c.index]));
jobPostingSchema.methods.toGateShape = function toGateShape() {
  return {
    jobId: this._id,
    status: this.status,
    closeDate: this.closeDate,
    skills: this.skills.map((s) => ({ key: s.key, label: s.label, minLevel: s.minLevel })),
    education: this.education ? EDU_INDEX[this.education] : null,
    certGroups: this.certGroups.map((g) => g.certs.map((c) => ({ catalogId: c.catalogId, label: c.label }))),
    clearance: this.clearance ? CLR_INDEX[this.clearance] : null,
    shift: this.shift,
    shifts: this.shifts && this.shifts.length ? Array.from(this.shifts) : [this.shift],
    arrangement: this.arrangement,
    areaLabel: this.areaLabel,
    areaRule: this.areaRule && (this.areaRule.point || this.areaRule.states)
      ? { point: this.areaRule.point, radiusMiles: this.areaRule.radiusMiles, states: this.areaRule.states }
      : null,
    startDate: this.startDate,
    startFirm: this.startFirm,
  };
};

module.exports = mongoose.model('JobPosting', jobPostingSchema);
