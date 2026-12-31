// Who just joined, how far they got, and who has gone quiet. Feeds the "New members" panel on the admin home and the
// 7am email to Kent (jobs/newMembersDigestJob.js). Every account counts, even one with no work history yet, which is
// why the old verification list (candidates with at least one entry) could hide a real signup for days.
//
// Steps, in the order a person usually does them: email confirmed, phone confirmed, ID checked, membership started.
// A "membership" is a free year or a paid plan. A person is STALLED when they have not finished every step and
// joined more than a day ago; NEW means they joined in the last 24 hours.
const DAY = 86400000;
const TZ = 'America/New_York';
const DEFAULT_IGNORE = ['@precheckd.com'];

// Staff test accounts stay out of the numbers. NEW_MEMBERS_IGNORE is a comma list of emails or @domains.
function ignoreList(env = process.env) {
  const raw = env.NEW_MEMBERS_IGNORE;
  const list = raw === undefined ? DEFAULT_IGNORE : String(raw).split(',');
  return list.map((s) => s.trim().toLowerCase()).filter(Boolean);
}
function isIgnored(email, list = ignoreList()) {
  const e = String(email || '').toLowerCase();
  return list.some((x) => (x.startsWith('@') ? e.endsWith(x) : e === x));
}

// Pure: turns one account into a plain row. `kind` is 'candidate' or 'recruiter'.
function describeMember(kind, doc, now = new Date()) {
  const billing = doc.billing || {};
  const joined = new Date(doc.createdAt || 0);
  const ageMs = new Date(now).getTime() - joined.getTime();
  const memberNow = billing.status === 'active' || billing.status === 'past_due';
  let membership = 'Membership';
  if (kind === 'candidate' && billing.candidateFreeYear && billing.candidateFreeYear.startedAt) membership = 'Free year';
  else if (kind === 'recruiter' && billing.freeYear && billing.freeYear.startedAt) membership = 'Free year';
  else if (memberNow) membership = 'Paid';
  const idDone = kind === 'recruiter'
    ? Boolean(doc.isIdentityVerified && doc.facialRecognitionVerifiedAt)
    : Boolean(doc.isIdentityVerified);
  const steps = [
    { key: 'email', label: 'Email', done: Boolean(doc.emailVerifiedAt) },
    { key: 'phone', label: 'Phone', done: Boolean(doc.isPhoneVerified) },
    { key: 'id', label: 'ID', done: idDone },
    { key: 'member', label: membership === 'Membership' ? 'Membership' : membership, done: memberNow },
  ];
  const complete = steps.every((s) => s.done);
  // Dismissed by staff, and no further along than when it was dismissed.
  const saved = doc.signupDismissedSteps;
  const dismissed = !complete && typeof saved === 'number' && steps.filter((s) => s.done).length <= saved;
  const lastDone = [...steps].reverse().find((s) => s.done);
  const next = steps.find((s) => !s.done);
  const isNew = ageMs >= 0 && ageMs < DAY;
  const name = [doc.firstName, doc.lastName].filter(Boolean).join(' ').trim() || doc.email || 'Unknown';
  return {
    kind,
    id: String(doc._id),
    name,
    email: doc.email || '',
    company: kind === 'recruiter' && doc.company && doc.company !== 'Not provided' ? doc.company : '',
    createdAt: joined,
    source: doc.source || null,
    steps,
    complete,
    stage: complete ? (membership === 'Free year' ? 'Free year started' : 'Member') : (lastDone ? `Got as far as: ${lastDone.label}` : 'Account created only'),
    nextStep: next ? next.label : null,
    membership: memberNow ? membership : null,
    isNew,
    dismissed,
    stalled: !complete && !dismissed && ageMs >= DAY,
    link: kind === 'candidate' ? `/verify/${doc._id}` : `/people/recruiter/${doc._id}`,
  };
}

// Pure: headline counts for a list of rows.
function summarize(rows) {
  return {
    total: rows.length,
    new24h: rows.filter((r) => r.isNew).length,
    members: rows.filter((r) => r.membership).length,
    stalled: rows.filter((r) => r.stalled).length,
  };
}

// Newest accounts first across candidates and recruiters. Claim accounts that a fraud report creates are not signups.
async function listNewMembers({ now = new Date(), days = 30, limit = 25, Candidate, Recruiter, ignore = ignoreList() } = {}) {
  const C = Candidate || require('../models/Candidate');
  const R = Recruiter || require('../models/Recruiter');
  const since = new Date(new Date(now).getTime() - days * DAY);
  const candFields = 'firstName lastName email createdAt source signupDismissedSteps emailVerifiedAt isPhoneVerified isIdentityVerified billing.status billing.candidateFreeYear.startedAt';
  const recFields = 'firstName lastName email company createdAt source signupDismissedSteps emailVerifiedAt isPhoneVerified isIdentityVerified facialRecognitionVerifiedAt billing.status billing.freeYear.startedAt';
  const [cands, recs] = await Promise.all([
    C.find({ createdAt: { $gte: since } }).select(candFields).sort({ createdAt: -1 }).limit(500).lean(),
    R.find({ createdAt: { $gte: since }, accountTier: { $ne: 'unverified_claim' } }).select(recFields).sort({ createdAt: -1 }).limit(500).lean(),
  ]);
  const rows = [
    ...cands.map((d) => describeMember('candidate', d, now)),
    ...recs.map((d) => describeMember('recruiter', d, now)),
  ].filter((r) => !isIgnored(r.email, ignore));
  rows.sort((a, b) => b.createdAt - a.createdAt);
  return { rows: rows.filter((r) => !r.dismissed).slice(0, limit), dismissed: rows.filter((r) => r.dismissed), summary: summarize(rows), days };
}

// Staff: take a stalled signup off the list (and the 7am email), or put it back. The account itself is not touched.
async function setDismissed(kind, id, on, { now = new Date(), Model } = {}) {
  const M = Model || require(kind === 'candidate' ? '../models/Candidate' : '../models/Recruiter');
  const doc = await M.findById(id);
  if (!doc) return false;
  const row = describeMember(kind, doc, now);
  if (on && !row.stalled) return false;
  await M.updateOne({ _id: doc._id }, { $set: { signupDismissedSteps: on ? row.steps.filter((s) => s.done).length : null } });
  return true;
}

// Eastern calendar day (YYYY-MM-DD) for a date. Pure.
const etDay = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: TZ });

// Pure: the last `days` Eastern calendar days ending today, oldest first, so a day with no signups still gets a bar.
function lastDays(days, now = new Date()) {
  const out = [];
  for (let i = days - 1; i >= 0; i -= 1) out.push(etDay(new Date(new Date(now).getTime() - i * DAY)));
  return out;
}

// Signups per day for the admin chart. Counts the same accounts the New members panel and the People page show:
// staff test accounts and fraud-report stubs are left out, and days are Eastern.
async function signupSeries({ now = new Date(), days = 30, Candidate, Recruiter, ignore = ignoreList() } = {}) {
  const C = Candidate || require('../models/Candidate');
  const R = Recruiter || require('../models/Recruiter');
  const since = new Date(new Date(now).getTime() - (days + 1) * DAY);
  const [cands, recs] = await Promise.all([
    C.find({ createdAt: { $gte: since } }).select('email createdAt').limit(5000).lean(),
    R.find({ createdAt: { $gte: since }, accountTier: { $ne: 'unverified_claim' } }).select('email createdAt').limit(5000).lean(),
  ]);
  const labels = lastDays(days, now);
  const tally = (docs) => {
    const by = {};
    docs.filter((d) => !isIgnored(d.email, ignore)).forEach((d) => { const k = etDay(d.createdAt); by[k] = (by[k] || 0) + 1; });
    return labels.map((k) => by[k] || 0);
  };
  return { labels, candidates: tally(cands), recruiters: tally(recs) };
}

const fmtWhen = (d) => new Date(d).toLocaleString('en-US', { timeZone: TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

// "3 hours ago", "2 days ago". Pure.
function ago(d, now = new Date()) {
  const mins = Math.max(0, Math.round((new Date(now).getTime() - new Date(d).getTime()) / 60000));
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs} hour${hrs === 1 ? '' : 's'} ago`;
  const days = Math.round(hrs / 24);
  return `${days} days ago`;
}


const escapeHtml = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const adminBase = (env = process.env) => `https://${env.ADMIN_HOSTNAME || 'admin.precheckd.com'}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// The 7am email. Subject carries the numbers so Kent can read it from the lock screen. Pure.
function buildDigest({ rows, summary }, now = new Date(), base = adminBase()) {
  const sevenDays = rows.filter((r) => new Date(now).getTime() - r.createdAt.getTime() < 7 * DAY);
  const week = sevenDays.length;
  const show = rows.filter((r) => r.isNew || r.stalled).slice(0, 15);
  const subject = `PreCheckd: ${plural(summary.new24h, 'new signup')}, ${summary.members} member${summary.members === 1 ? '' : 's'} so far, ${summary.stalled} stalled`;
  const lines = show.map((r) => {
    const tag = r.isNew ? 'NEW' : 'STALLED';
    const color = r.isNew ? '#1B8A4B' : '#B91C1C';
    const done = r.steps.map((s) => `${s.done ? '✓' : '✗'} ${escapeHtml(s.label)}`).join(' &nbsp; ');
    return `<p style="margin:0 0 12px;"><strong style="color:${color};">${tag}</strong> <a href="${base}${r.link}">${escapeHtml(r.name)}</a> (${r.kind}) &middot; ${escapeHtml(r.email)}<br>`
      + `Joined ${escapeHtml(ago(r.createdAt, now))} &middot; source: ${r.source ? escapeHtml(r.source) : 'untagged'} &middot; ${escapeHtml(r.stage)}<br>${done}</p>`;
  });
  const html = `<p><strong>${plural(summary.new24h, 'new signup')}</strong> in the last 24 hours, ${plural(week, 'signup')} in the last 7 days, `
    + `${summary.members} with a membership, ${summary.stalled} stalled (joined over a day ago, not finished).</p>`
    + (lines.length ? lines.join('') : '<p>Nobody new and nobody stalled right now.</p>')
    + `<p><a href="${base}/">Open the admin home</a></p>`;
  return { subject, html };
}

// Hourly timer calls this; it sends once a day, from 7am Eastern, and the DigestRun unique index stops a second send.
async function runNewMembersDigest({ now = new Date(), send, claim, list } = {}) {
  const hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: TZ }).format(new Date(now))) % 24;
  if (hour < 7) return { sent: 0, reason: 'too early' };
  const day = new Date(now).toLocaleDateString('en-CA', { timeZone: TZ });
  const claimDay = claim || (async (d) => {
    try { await require('../models/DigestRun').create({ key: 'new-members', day: d }); return true; } catch (err) { if (err && err.code === 11000) return false; throw err; }
  });
  if (!(await claimDay(day))) return { sent: 0, reason: 'already sent' };
  const data = await (list ? list({ now }) : listNewMembers({ now }));
  const mail = buildDigest(data, now);
  if (!list) try {
    const waiting = await require('./redditAlerts').waitingCount();
    if (waiting) mail.html += `<p><a href="${adminBase()}/reddit-replies">${waiting} Reddit repl${waiting === 1 ? 'y' : 'ies'} waiting</a></p>`;
  } catch (e) { /* the digest still goes out */ }
  await (send || require('./emailService').sendStaffDigestEmail)(mail);
  return { sent: 1, summary: data.summary };
}

module.exports = { etDay, lastDays, signupSeries, describeMember, summarize, listNewMembers, setDismissed, ignoreList, isIgnored, fmtWhen, ago, buildDigest, runNewMembersDigest, DAY };
