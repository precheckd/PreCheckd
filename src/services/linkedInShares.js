// Staff queue for jobs whose recruiter ticked "let PreCheckd share this on LinkedIn".
// Nothing posts automatically: staff open the share link, write the post, then mark the job shared.
const JobPosting = require('../models/JobPosting');
const Recruiter = require('../models/Recruiter');
const pub = require('./publicJob');

const linkedInShareUrl = (url) => `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(url)}`;

// A starter post, only from what the public job page already shows.
function suggestedText(p) {
  const j = pub.publicShape(p);
  const bits = [j.location, j.payLine].filter(Boolean).join(' · ');
  return `New on PreCheckd: ${j.title} at ${j.hiringCompany}.${bits ? ' ' + bits + '.' : ''} Posted by a recruiter whose identity PreCheckd has verified. Candidates apply with skills they have already proven.`;
}

const row = (p, rec) => {
  const url = pub.BASE_URL() + pub.pathOf(p);
  return {
    id: String(p._id), title: p.title, company: p.hiringCompany, url, shareUrl: linkedInShareUrl(url), text: suggestedText(p),
    recruiter: rec ? `${rec.firstName} ${rec.lastName || ''}`.trim() : '?', recruiterEmail: rec ? rec.email : '',
    consentAt: p.shareConsentAt, sharedAt: p.linkedInSharedAt, closeDate: p.closeDate,
  };
};

async function queue(now = Date.now()) {
  const waiting = (await JobPosting.find({ shareConsentAt: { $ne: null }, linkedInSharedAt: null, status: 'open' }).sort({ shareConsentAt: 1 }).limit(100))
    .filter((p) => pub.isOpenNow(p, now));
  const done = await JobPosting.find({ linkedInSharedAt: { $ne: null } }).sort({ linkedInSharedAt: -1 }).limit(30);
  const all = [...waiting, ...done];
  const recs = new Map((await Recruiter.find({ _id: { $in: all.map((p) => p.recruiterId) } })).map((r) => [String(r._id), r]));
  return { waiting: waiting.map((p) => row(p, recs.get(String(p.recruiterId)))), done: done.map((p) => row(p, recs.get(String(p.recruiterId)))) };
}

async function waitingCount(now = Date.now()) {
  return (await JobPosting.find({ shareConsentAt: { $ne: null }, linkedInSharedAt: null, status: 'open' }, 'status closeDate')).filter((p) => pub.isOpenNow(p, now)).length;
}

// Marks one job shared and tells the recruiter. Only a job that is open, opted in and not already marked.
async function markShared(id, mailer, now = Date.now()) {
  const p = await JobPosting.findById(id);
  if (!p || !p.shareConsentAt || p.linkedInSharedAt || !pub.isOpenNow(p, now)) return { ok: false };
  p.linkedInSharedAt = new Date(now);
  await p.save();
  let emailed = false;
  try {
    const rec = await Recruiter.findById(p.recruiterId);
    if (rec && rec.email && mailer) { await mailer.sendJobSharedEmail(rec, p, { publicUrl: pub.BASE_URL() + pub.pathOf(p) }); emailed = true; }
  } catch (e) { console.error('[linkedin share] recruiter email failed:', e.message); }
  return { ok: true, emailed };
}

module.exports = { queue, waitingCount, markShared, suggestedText, linkedInShareUrl };
