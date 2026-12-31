const mongoose = require('mongoose');
const billingSchema = require('./billingSchema');
const crypto = require('crypto');
const { guessLevel, LEVELS: EDUCATION_LEVEL_LIST } = require('../utils/educationLevel');

const workHistorySchema = new mongoose.Schema({
  employerName: { type: String, required: true },
  jobTitle: { type: String, required: true },
  startDate: { type: String, default: null }, // "YYYY-MM" — not always determinable from a resume
  endDate: { type: String, default: null }, // null means current
  verified: { type: Boolean, default: false },
  verifiedAt: { type: Date, default: null },
  // How staff confirmed it (utils/verificationTags.js): the employer itself, or only the candidate's documents.
  verifiedVia: { type: String, enum: [null, 'source', 'documents'], default: null },
  // Who can confirm this job, chosen by the candidate on the "who can confirm your jobs" page (services/jobContacts.js).
  // contactChoice: 'verify' (confirm title and dates), 'verify_reference' (also ask if they would be a reference) or
  // 'hold' (do not contact this employer yet). Null means not answered yet. Blank manager = verified by hand by staff.
  contactChoice: { type: String, enum: [null, 'verify', 'verify_reference', 'hold'], default: null },
  manager: {
    name: { type: String, default: '' },
    email: { type: String, default: '' },
    phone: { type: String, default: '' },
    // The candidate says this contact was their manager. Only then are the claims below sent to them.
    isManager: { type: Boolean, default: false },
  },
  // Up to 3 short things the candidate wants their manager to confirm (a number, a result). confirmedAt is set only
  // when the manager answered "accurate" and staff approved it (services/jobClaims.js). Editing the text makes a new
  // claim, so a confirmation never carries over to different words.
  claims: {
    type: [new mongoose.Schema({
      text: { type: String, required: true },
      confirmedAt: { type: Date, default: null },
      personalEmail: { type: Boolean, default: false },
    })],
    default: [],
  },
}, { _id: false });

const educationHistorySchema = new mongoose.Schema({
  schoolName: { type: String, required: true },
  // The school directory entry this was picked from (models/School). Null for a school typed in by hand.
  schoolId: { type: mongoose.Schema.Types.ObjectId, ref: 'School', default: null },
  degree: { type: String, required: true },
  // Level the job apply gate reads (a higher level satisfies a lower one). Chosen by the candidate;
  // changing it makes a new, unverified entry. Entries saved before levels existed have none and fall
  // back to a guess from the degree text (see utils/educationLevel.js).
  level: { type: String, enum: [null, 'high_school', 'associate', 'bachelor', 'master', 'doctorate'], default: null },
  graduationDate: { type: String, default: null }, // "YYYY-MM" — not always determinable from a resume
  verified: { type: Boolean, default: false },
  verifiedAt: { type: Date, default: null },
  // How staff confirmed it (utils/verificationTags.js): the school itself, or only the candidate's documents.
  verifiedVia: { type: String, enum: [null, 'source', 'documents'], default: null },
  // The school confirmed they are enrolled but have not finished. Kept apart from verified on purpose, so a degree
  // still in progress never passes for one they hold (apply gate, certificate, public page).
  enrollmentVerifiedAt: { type: Date, default: null },
}, { _id: false });

// The level the apply gate will read for this entry, and a label for staff screens.
educationHistorySchema.virtual('effectiveLevel').get(function () { return this.level || guessLevel(this.degree); });
educationHistorySchema.virtual('levelLabel').get(function () {
  const found = EDUCATION_LEVEL_LIST.find((l) => l.code === this.effectiveLevel);
  if (!found) return 'Not set';
  return this.level ? found.label : `${found.label} (guessed from the degree text)`;
});

const certificationSchema = new mongoose.Schema({
  name: { type: String, required: true },
  credentialId: { type: String, default: null },
  verified: { type: Boolean, default: false },
  verifiedAt: { type: Date, default: null },
  // Last day the cert is valid (UTC midnight of that day), or null if it has
  // no expiry. Copied from Credly when matched; otherwise entered by hand.
  expiresAt: { type: Date, default: null },
  // Expiry reminders already sent, as "<expiry day>:<days>" (e.g.
  // "2027-03-01:30"). Keyed by expiry day, so a renewal (new date) starts
  // fresh without needing to clear anything.
  remindersSent: { type: [String], default: [] },
}, { _id: false });

// A badge found in a candidate's Credly wallet that doesn't match any
// certification they've already listed — shown to them as an opt-in
// "add this?" prompt, never added automatically.
const credlyUnmatchedBadgeSchema = new mongoose.Schema({
  badgeId: { type: String, required: true },
  name: { type: String, required: true },
  issuerName: { type: String, default: null },
  issuedAt: { type: String, default: null },
  expiresAt: { type: String, default: null },
}, { _id: false });

// One recorded answer to a fixed interview question (see
// src/utils/interviewQuestions.js for the question bank). No scoring field
// here — a rubric exists for later use, but this pass only stores the video.
const interviewVideoSchema = new mongoose.Schema({
  questionId: { type: Number, required: true },
  question: { type: String, required: true },
  videoUrl: { type: String, default: null },
  recordedAt: { type: Date, default: null },
}, { _id: false });

function generateAnonId() {
  return crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 4);
}

const candidateSchema = new mongoose.Schema({
  firstName: {
    type: String,
    required: true
  },
  lastName: {
    type: String,
    required: true
  },
  slug: {
    type: String,
    required: true,
    unique: true
  },
  anonId: {
    type: String,
    unique: true,
    default: generateAnonId
  },
  email: {
    type: String,
    required: true,
    unique: true
  },
  phone: {
    type: String,
    required: true,
    unique: true
  },
  passwordHash: {
    type: String,
    default: null
  },

  bio: {
    type: String,
    default: null
  },
  profilePhotoUrl: {
    type: String,
    default: null
  },
  introVideoUrl: {
    type: String,
    default: null
  },
  interviewVideos: {
    type: [interviewVideoSchema],
    default: []
  },

  workHistory: {
    type: [workHistorySchema],
    default: []
  },
  educationHistory: {
    type: [educationHistorySchema],
    default: []
  },
  certifications: {
    type: [certificationSchema],
    default: []
  },
  resumeUrl: {
    type: String,
    default: null
  },
  resumeParsingStatus: {
    type: String,
    enum: ['none', 'pending', 'complete', 'failed'],
    default: 'none'
  },

  // Credly username (not a full URL — just the identifier, e.g. "kent-mayer"
  // from credly.com/users/kent-mayer). Populated either by a successful
  // background auto-guess or by the candidate manually providing it on the
  // edit screen. Used to fetch their public badge wallet and auto-verify
  // matching certifications.
  credlyUsername: {
    type: String,
    default: null
  },
  credlyLastSyncedAt: {
    type: Date,
    default: null
  },
  // Badges found in the candidate's Credly wallet during the last sync
  // that didn't match any existing certification entry — surfaced as an
  // opt-in "we found more badges, want to add them?" prompt. Cleared as
  // the candidate adds or dismisses each one.
  credlyUnmatchedBadges: {
    type: [credlyUnmatchedBadgeSchema],
    default: []
  },

  isPhoneVerified: {
    type: Boolean,
    default: false
  },
  phoneVerifiedAt: {
    type: Date,
    default: null
  },

  // When they ticked the Terms / Privacy box at signup (null on older accounts).
  // The electronic authorization signed at signup (services/releaseAuthorization.js): lets PreCheckd contact the
  // employers and schools on the profile to confirm the facts. Kept as the signing record.
  releaseAuthorization: {
    version: { type: Number, default: null },
    typedName: { type: String, default: null },
    acceptedAt: { type: Date, default: null },
    ip: { type: String, default: null },
  },
  // Needed only while a degree check is in progress; deleted when the last one closes (services/educationDob.js).
  // Their LinkedIn profile (self-reported, not verified); noLinkedin is the explicit "I don't have one".
  linkedinUrl: { type: String, default: null },
  noLinkedin: { type: Boolean, default: false },
  verificationDob: { type: String, default: null },
  verificationPriorNames: { type: String, default: null },
  termsAcceptedAt: {
    type: Date,
    default: null
  },
  emailVerifiedAt: {
    type: Date,
    default: null
  },
  emailVerificationToken: {
    type: String,
    default: null
  },
  emailVerificationExpires: {
    type: Date,
    default: null
  },

  // Password reset / first-time-set-password token flow (also doubles as
  // the one-time migration link for accounts created before passwords
  // existed). Single-use, cleared as soon as it's consumed.
  loginToken: {
    type: String,
    default: null
  },
  loginTokenExpires: {
    type: Date,
    default: null
  },

  isIdentityVerified: {
    type: Boolean,
    default: false
  },
  identityVerifiedAt: {
    type: Date,
    default: null
  },
  facialRecognitionVerifiedAt: {
    type: Date,
    default: null
  },
  billing: { type: billingSchema, default: () => ({}) },
  // Stripe Identity sessions created so far; capped at 2 so a non-refundable fee cannot be used to burn ID checks.
  // Extra skill-test credits staff have granted over the years. They never expire and are spent after the monthly ones.
  creditBonusGranted: { type: Number, default: 0 },
  idSessionsCreated: { type: Number, default: 0 },
  stripeVerificationSessionId: {
    type: String,
    default: null
  },

  skillsAssessmentCompletedAt: {
    type: Date,
    default: null
  },
  skillsAssessmentScore: {
    type: Number,
    default: null
  },

  backgroundCheckStatus: {
    type: String,
    default: null
  },

  // Self-reported, not verified (no verification path for this exists —
  // flagged as such wherever it's shown to a recruiter). A fixed list
  // rather than free text so recruiters can actually filter by it.
  securityClearance: {
    type: String,
    enum: ['none', 'public_trust', 'secret', 'top_secret', 'ts_sci', 'other'],
    default: 'none'
  },
  // Free text, only meaningful when securityClearance === 'other'.
  securityClearanceOther: {
    type: String,
    default: null
  },
  // Opt-in, off by default: let recruiters find this candidate by clearance level in search. The job
  // apply gate always uses the real value above, shown or not.
  showClearanceInSearch: {
    type: Boolean,
    default: false
  },

  // Optional, informational only — not used to filter anything. Same tier
  // as preferredSalary: good context for a recruiter who's already
  // reaching out, not a search gate.
  noticePeriod: {
    type: String,
    enum: ['immediately_available', 'two_weeks', 'currently_employed_flexible'],
    default: null
  },

  // Computed from workHistory, never self-declared (Kent: no claiming 10
  // years of experience when the work history only shows 3). Recomputed
  // in the pre-save hook below whenever work history changes. null until
  // there's at least one work-history entry with a usable start date.
  // Informational only — NOT a required field and NOT used to gate
  // anything. An earlier pass also bucketed this into an overall
  // Entry/Mid/Senior/Lead band and required it for search visibility;
  // rolled back (Oct 3, 2026) since there's no honest single-number way
  // to separate "25 years as a help-desk tech" from "25 years running
  // infrastructure." That distinction is going to come from a future
  // per-skill leveling system instead (see roadmap) — not this field.
  experienceYears: {
    type: Number,
    default: null
  },

  status: {
    type: String,
    default: 'pre_candidate'
  },
  fullVerificationComplete: {
    type: Boolean,
    default: false
  },

  // Guided setup after signup (see utils/candidateOnboarding.js). `required` is
  // switched on only for accounts created after this shipped, so existing
  // candidates are never sent back through it. `completedAt` is stamped the first
  // time every required step is done; the redirect to /setup stops then.
  onboarding: {
    required: { type: Boolean, default: false },
    sharingConfirmedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    // Setup reminder emails already sent ('d1', 'd3', 'd7'); see services/setupReminders.js.
    remindersSent: { type: [String], default: [] }
  },

  // Nudges about the "who can confirm your jobs" page: one bell notice and one email, each sent once
  // (services/jobContactReminders.js).
  jobContactNudge: {
    bellAt: { type: Date, default: null },
    emailAt: { type: Date, default: null }
  },

  // Whether this candidate shows up in recruiters' candidate search.
  // Defaults to on — a candidate who built a profile here is assumed to
  // want to be found, and a surprise opt-in step would just mean quieter
  // profiles with no obvious reason why. Toggled off from the edit page.
  openToOpportunities: {
    type: Boolean,
    default: true
  },

  // The code a candidate gives recruiters they choose to share their profile with (services/profileInvites.js).
  // Anyone who enters it can add this candidate to their list, so the candidate can replace it or remove people at any time.
  inviteCode: { type: String, unique: true, sparse: true, uppercase: true, trim: true },
  inviteCodeCreatedAt: { type: Date, default: null },

  // Whether this candidate has a public /verify/:slug page. Off by default
  // and always an explicit opt-in: the page shows they're on PreCheckd, which
  // is exactly what the pre-connection anonymization otherwise hides.
  publicVerifyPage: {
    type: Boolean,
    default: false
  },

  // Skill keys (from skill assessments) this candidate has chosen NOT to show recruiters.
  // Empty means every tested skill is shown. Recruiters see only the count tested vs shown.
  hiddenSkillKeys: { type: [String], default: [] },
  // Opt-in: also show recruiters the easy/medium/hard breakdown (questions right out of asked) for
  // each skill the candidate is showing. Off by default; levels are always the headline.
  showSkillBreakdown: { type: Boolean, default: false },
  // Updates feed: opt in to telling recruiter connections about verified certs/degrees and shown skill levels.
  shareUpdates: { type: Boolean, default: false },
  // Facts already announced (or silently skipped before the switch was on), so nothing is announced twice.
  announcedKeys: { type: [String], default: [] },
  // Denormalized copy of the skills recruiters may see (shown, Foundational or above), kept in sync by
  // services/skills.js refreshSkillSummary so recruiter search can query it. Staleness is computed
  // from takenAt at search time because it changes with the calendar, not with an event.
  skillSummary: {
    type: [{
      key: String, label: String, level: String, grandmaster: Boolean, levelIndex: Number, takenAt: Date, _id: false
    }],
    default: []
  },

  // Skills whose level the candidate chose to make public at /achievements/:slug/:key (opt-in, one by one),
  // and how many visits arrived through a shared link (?ref=share), owner visits excluded.
  sharedSkills: { type: [String], default: [] },
  achievementVisits: { type: Number, default: 0 },
  // "I got a job" shares (opt-in, one per hire). The company name and hashtag are included only if the
  // candidate chose them; otherwise the public page says only that they were hired through PreCheckd.
  sharedHires: {
    type: [{ applicationId: mongoose.Schema.Types.ObjectId, company: { type: String, default: '', maxlength: 100 }, hashtag: { type: String, default: '', maxlength: 31 }, at: Date, _id: false }],
    default: []
  },

  // Job-title test results the candidate chose to show recruiters (exact score, so recruiters can
  // filter on it). Kept in sync by refreshSkillSummary; staleness is computed from takenAt at search time.
  titleSummary: {
    type: [{
      assessmentId: String, name: String, score: Number, right: Number, total: Number, takenAt: Date, _id: false
    }],
    default: []
  },

  // Which verified sections the public page shows. Chosen by the candidate.
  // Only verified entries are ever shown, and never employer or school names.
  // Certifications default on (the original page content); degrees and job
  // titles are off until the candidate switches them on.
  publicSections: {
    certifications: { type: Boolean, default: true },
    degrees: { type: Boolean, default: false },
    jobTitles: { type: Boolean, default: false }
  },

  // GeoJSON MultiPolygon of the area(s) a candidate is willing to work —
  // drawn freehand on a map rather than expressed as a commute radius, so
  // a candidate can trace exactly where they'll go (e.g. Manhattan but not
  // Brooklyn) and exclude areas a radius would wrongly include (e.g. across
  // the Long Island Sound). MultiPolygon natively supports multiple
  // disjoint shapes, so no extra schema work was needed for that.
  //
  // Deliberately no `default` here: a candidate who hasn't drawn anything
  // should simply omit this field rather than store an empty/invalid
  // coordinates array, which can fail 2dsphere validation. The 2dsphere
  // index below still applies — documents without the field are just
  // excluded from geo queries, which is the desired behavior (no drawn
  // area means "not matched by a pinned job location" rather than
  // "matches everywhere").
  workAreas: {
    type: {
      type: String,
      enum: ['MultiPolygon'],
    },
    // Mixed rather than a strictly-typed nested array — GeoJSON
    // MultiPolygon coordinates nest four levels deep ([polygon][ring]
    // [point][lng/lat]), and Mongoose's array-of-array casting at that
    // depth is unreliable. MongoDB validates the shape at the 2dsphere
    // index itself, so strict schema typing here isn't needed.
    coordinates: mongoose.Schema.Types.Mixed,
  },

  // Minimum salary the candidate would ever accept — a hard floor, never
  // shown to recruiters, used only to silently filter them out of
  // /candidate-search results a recruiter's stated budget can't meet.
  // One of the required "matching fields" (see
  // utils/candidateMatchingRequirements.js) that gate search visibility.
  minSalaryAmount: {
    type: Number,
    default: null
  },
  minSalaryType: {
    type: String,
    enum: ['annual', 'hourly'],
    default: 'annual'
  },
  // Pre-computed on save (hourly amounts * 2080, the standard 40hr/week x
  // 52-week full-time year) so search can compare a single number instead
  // of doing unit conversion inside a database query.
  minSalaryAnnualEquivalent: {
    type: Number,
    default: null
  },

  // Preferred/target salary — collected now but not used to filter
  // anything yet. Reserved for a future ranked-match feature (closer to
  // "best fit" than "hard cutoff"); minSalary above stays the only thing
  // that actually excludes a candidate from a recruiter's search.
  preferredSalaryAmount: {
    type: Number,
    default: null
  },
  preferredSalaryType: {
    type: String,
    enum: ['annual', 'hourly'],
    default: 'annual'
  },

  // Where the candidate is willing to work, arrangement-wise. A multi-select
  // — a candidate can pick more than one (e.g. remote + hybrid). Starts
  // empty and is one of the required matching fields (see
  // utils/candidateMatchingRequirements.js): leaving it blank would mean
  // "I'm not willing to work remote, hybrid, or in-office," which isn't a
  // real answer for someone job-hunting, so it's required rather than
  // defaulting to "open to any" the way other optional fields do.
  workArrangement: {
    type: [String],
    enum: ['remote', 'hybrid', 'in_office'],
    default: []
  },

  // Shifts the candidate is willing to work (replaces the weekly days-and-hours picker below, which
  // is no longer shown or read; its data is left in place). Same choices as a job posting's shift.
  shifts: {
    type: [String],
    enum: ['daytime', 'evenings', 'overnight', 'rotating', 'flexible'],
    default: []
  },
  // The first day the candidate could start a new job (a calendar day, stored as UTC midnight).
  // Optional. A job with a firm start date blocks only candidates who set a later date.
  availableFrom: {
    type: Date,
    default: null
  },

  // DEPRECATED (replaced by `shifts`): optional recurring weekly availability — NOT one of the required
  // matching fields (unlike workAreas/minSalary). A candidate who leaves
  // this blank still shows up normally; it only matters once a recruiter
  // filters a search by a role's required hours (see
  // utils/availabilityMatching.js), at which point it's used to group —
  // not simply exclude — results, since "never set" isn't the same as
  // "confirmed can't do it."
  availableDays: {
    type: [String],
    enum: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
    default: []
  },
  // "HH:MM" 24-hour time strings. An end time at or before the start time
  // means the window wraps past midnight (an overnight shift) rather than
  // being treated as invalid.
  availableStartTime: {
    type: String,
    default: null
  },
  availableEndTime: {
    type: String,
    default: null
  },

  // Which tagged link they arrived through (services/sources.js), if any.
  source: { type: String, default: null },
  // How many work and school entries the automatic case start (services/autoCases.js) has already looked at.
  autoCasesCount: { type: Number, default: 0 },
  // Staff dismissed this unfinished signup from the New members list when it had this many steps done. It shows again
  // as soon as the person gets further (services/newMembers.js). null = not dismissed.
  signupDismissedSteps: { type: Number, default: null },
  createdAt: {
    type: Date,
    default: Date.now
  },
  updatedAt: {
    type: Date,
    default: Date.now
  },

  // When this account's last unread-messages digest email went out (see
  // services/messageDigest.js) — at most one a day, and also what stops two
  // server instances from both sending it.
  lastMessageDigestAt: {
    type: Date,
    default: null
  },

  // Weekly emails (services/weeklyEmails.js). Candidates get a Monday recap
  // and a Thursday "new unread messages" email instead of the daily digest.
  // weeklyEmailOptOut turns off both (cert expiry reminders are separate
  // service notices and are not affected). The timestamps stop double sends
  // and mark which messages the Thursday email still needs to cover.
  // Skill-test reminder emails (retake open, result needs retake, link expiring). Results and review
  // outcome emails are service notices and are always sent.
  skillRemindersOptOut: { type: Boolean, default: false },
  weeklyEmailOptOut: {
    type: Boolean,
    default: false
  },
  lastWeeklyEmailAt: {
    type: Date,
    default: null
  },
  lastUnreadEmailAt: {
    type: Date,
    default: null
  },
  unreadCoveredThrough: {
    type: Date,
    default: null
  }
});

const FULL_TIME_ANNUAL_HOURS = 2080; // 40 hrs/week * 52 weeks — standard full-time-year assumption
const { computeExperience } = require('../utils/experienceLevel');

candidateSchema.pre('save', function(next) {
  this.updatedAt = Date.now();

  if (typeof this.minSalaryAmount === 'number' && this.minSalaryAmount > 0) {
    this.minSalaryAnnualEquivalent = this.minSalaryType === 'hourly'
      ? this.minSalaryAmount * FULL_TIME_ANNUAL_HOURS
      : this.minSalaryAmount;
  } else {
    this.minSalaryAnnualEquivalent = null;
  }

  const { years } = computeExperience(this.workHistory);
  this.experienceYears = years;

  next();
});

candidateSchema.index({ workAreas: '2dsphere' });

// After any save, check (a little later, once per burst) whether the candidate now qualifies for open jobs.
candidateSchema.post('save', function afterSave(doc) {
  try { require('../services/jobMatches').scheduleSweep(doc._id); } catch (e) { /* never break a save */ }
});

module.exports = mongoose.model('Candidate', candidateSchema);