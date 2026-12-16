const mongoose = require('mongoose');

// One attempt to verify one employment or education entry by contacting the employer or school, and (if that
// goes nowhere) the candidate. Staff start it from the verify screen. The schedule is fixed (see
// services/verificationCases.js): the candidate is told on day 0, the employer is emailed on business days
// 1, 3 and 5 and phoned on 3 and 5, and on day 7 the case opens to the candidate with a request for help.
const stepSchema = new mongoose.Schema({
  key: { type: String, required: true },                         // email0 (older cases: email1), call3, email3, call5, email5, open7
  type: { type: String, enum: ['email', 'call', 'open'], required: true },
  day: { type: Number, required: true },                         // business days after the case started
  doneAt: { type: Date, default: null },
  note: { type: String, default: '' }                            // outcome of a call, 'skipped' for a missed email
}, { _id: false });

const logSchema = new mongoose.Schema({
  at: { type: Date, default: Date.now },
  text: { type: String, required: true }
}, { _id: false });

const verificationCaseSchema = new mongoose.Schema({
  candidateId: { type: mongoose.Schema.Types.ObjectId, ref: 'Candidate', required: true, index: true },
  category: { type: String, enum: ['workHistory', 'educationHistory'], required: true },
  // Snapshot of the entry, so the case still reads right if the candidate edits their profile.
  subject: { type: String, required: true },                     // employer or school
  detail: { type: String, default: '' },                         // job title or degree
  dates: { type: String, default: '' },
  contact: {
    name: { type: String, default: '' },
    email: { type: String, default: '' },
    phone: { type: String, default: '' }
  },
  // Where the contact came from: manual (staff typed it), guessed (a pattern address from the school directory that no
  // person has answered yet) or confirmed (a person answered from it). A date of birth is sent only to a confirmed one.
  contactStatus: { type: String, enum: ['manual', 'guessed', 'confirmed'], default: 'manual' },
  schoolId: { type: mongoose.Schema.Types.ObjectId, ref: 'School', default: null },
  // Work cases only. The candidate asked us to also ask this contact if they would be a reference, and what the contact
  // answered on the one-time confirm page (/confirm-job/:token). The answer never verifies anything by itself: staff read it.
  wantsReference: { type: Boolean, default: false },
  managerAnswer: {
    answer: { type: String, enum: [null, 'accurate', 'different', 'cannot'], default: null },
    correctedTitle: { type: String, default: '' },
    correctedDates: { type: String, default: '' },
    referenceWilling: { type: Boolean, default: null },
    answeredAt: { type: Date, default: null }
  },
  // Work cases only. The claims the candidate asked their manager to confirm, frozen when the case started. claimId points
  // at the claim on the candidate's job entry. answer is what the manager picked on the confirm page; approvedAt is set when
  // staff approve a claim the manager called accurate (services/jobClaims.js), and only then does it show to recruiters.
  claims: [{
    _id: false,
    claimId: { type: mongoose.Schema.Types.ObjectId, required: true },
    text: { type: String, required: true },
    answer: { type: String, enum: [null, 'accurate', 'not_accurate', 'cannot'], default: null },
    approvedAt: { type: Date, default: null }
  }],
  // What the candidate authorized, as it stood when the case started.
  authorization: { version: { type: Number, default: null }, typedName: { type: String, default: null }, acceptedAt: { type: Date, default: null } },
  status: { type: String, enum: ['outreach', 'with_candidate', 'verified', 'unable'], default: 'outreach', index: true },
  startedAt: { type: Date, default: Date.now },
  openedAt: { type: Date, default: null },                       // day 7: handed to the candidate
  closedAt: { type: Date, default: null },
  steps: { type: [stepSchema], default: [] },
  log: { type: [logSchema], default: [] },                       // staff-only history
  // Legal hold: documents are exempt from the automatic purge until staff release it.
  legalHold: { type: Boolean, default: false },
  legalHoldAt: { type: Date, default: null },
  // Whose turn it is in the thread: 'staff' after a candidate reply, 'candidate' after ours. Null until anyone writes.
  turn: { type: String, enum: [null, 'staff', 'candidate'], default: null }
}, { timestamps: true });

module.exports = mongoose.model('VerificationCase', verificationCaseSchema);
