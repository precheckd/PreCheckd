// The admin "People" page: every candidate and recruiter in one list, newest first, so nothing is hidden behind a
// narrower queue. Staff test accounts (the NEW_MEMBERS_IGNORE list, default @precheckd.com) and the stubs a fraud report
// creates for a reported address are left out by default and shown, clearly labeled, when asked.
const nm = require('./newMembers');

const PAGE_SIZE = 50;
const FETCH_CAP = 5000;
const STATUSES = ['all', 'finished', 'stalled', 'member'];
const KINDS = ['all', 'candidate', 'recruiter'];

// 'test' | 'claim' | 'viewer' | 'standard'. Pure.
function labelFor(kind, doc, ignore) {
  if (nm.isIgnored(doc.email, ignore)) return 'test';
  if (kind === 'recruiter' && doc.accountTier === 'unverified_claim') return 'claim';
  if (kind === 'recruiter' && doc.accountTier === 'viewer') return 'viewer';
  return 'standard';
}

// Pure: one row for the list.
function toRow(kind, doc, now, ignore) {
  const row = nm.describeMember(kind, doc, now);
  row.label = labelFor(kind, doc, ignore);
  return row;
}

// Pure: apply the page's filters to rows that already carry a label.
function filterRows(rows, { q = '', kind = 'all', status = 'all', source = '', showHidden = false } = {}) {
  const needle = String(q || '').trim().toLowerCase();
  const tag = String(source || '').trim().toLowerCase();
  return rows.filter((r) => {
    if (!showHidden && (r.label === 'test' || r.label === 'claim')) return false;
    if (kind !== 'all' && r.kind !== kind) return false;
    if (status === 'finished' && !r.complete) return false;
    if (status === 'stalled' && !r.stalled) return false;
    if (status === 'member' && !r.membership) return false;
    if (tag === 'untagged' && r.source) return false;
    if (tag && tag !== 'untagged' && String(r.source || '').toLowerCase() !== tag) return false;
    if (needle && !`${r.name} ${r.email} ${r.company}`.toLowerCase().includes(needle)) return false;
    return true;
  });
}

// Loads and filters. Models can be passed in for tests.
async function listPeople(opts = {}, { now = new Date(), Candidate, Recruiter, ignore = nm.ignoreList() } = {}) {
  const C = Candidate || require('../models/Candidate');
  const R = Recruiter || require('../models/Recruiter');
  const candFields = 'firstName lastName email createdAt source signupDismissedSteps emailVerifiedAt isPhoneVerified isIdentityVerified billing.status billing.candidateFreeYear.startedAt';
  const recFields = 'firstName lastName email company createdAt source signupDismissedSteps accountTier emailVerifiedAt isPhoneVerified isIdentityVerified facialRecognitionVerifiedAt billing.status billing.freeYear.startedAt';
  const [cands, recs] = await Promise.all([
    C.find({}).select(candFields).sort({ createdAt: -1 }).limit(FETCH_CAP).lean(),
    R.find({}).select(recFields).sort({ createdAt: -1 }).limit(FETCH_CAP).lean(),
  ]);
  const all = [...cands.map((d) => toRow('candidate', d, now, ignore)), ...recs.map((d) => toRow('recruiter', d, now, ignore))]
    .sort((a, b) => b.createdAt - a.createdAt);
  const hiddenCount = all.filter((r) => r.label === 'test' || r.label === 'claim').length;
  const rows = filterRows(all, opts);
  const page = Math.max(1, parseInt(opts.page, 10) || 1);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const cur = Math.min(page, pages);
  return {
    rows: rows.slice((cur - 1) * PAGE_SIZE, cur * PAGE_SIZE),
    total: rows.length, page: cur, pages, hiddenCount,
    counts: { candidates: rows.filter((r) => r.kind === 'candidate').length, recruiters: rows.filter((r) => r.kind === 'recruiter').length },
    truncated: cands.length >= FETCH_CAP || recs.length >= FETCH_CAP,
  };
}

module.exports = { listPeople, filterRows, toRow, labelFor, PAGE_SIZE, STATUSES, KINDS };
