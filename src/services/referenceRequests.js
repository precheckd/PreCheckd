// "Request a reference": a candidate asks anyone they have worked with to write a short reference. The person gets one
// emailed link (no account). What they write waits for staff review, then recruiters who already have the candidate's
// profile can see it, labeled as written by someone the candidate named (PreCheckd does not verify who they are).
// Kent's rules (Dec 15): anyone can be asked; no cap on saved references; three fields (how they know them and what it is
// like to work with them, biggest strength, something they are growing in: optional); the writer can take it back or ask
// never to be emailed again; contact details in the text are refused; we cap REQUESTS per day so we are not a way to email
// strangers.
const crypto = require('crypto');
const ReferenceRequest = require('../models/ReferenceRequest');
const { scanText } = require('../utils/textScan');
const { isFreeMail, looksLikeEmail } = require('./jobContacts');

const LIMITS = { perDay: 5, openMax: 40, message: 300, about: 500, strength: 300, growth: 300, expireDays: 60, remindAfterDays: 3 };
const CONTACT_CODES = ['email', 'phone', 'link', 'off_platform'];
const DAY_MS = 24 * 60 * 60 * 1000;
const clip = (v, n) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, n);
const base = () => (process.env.APP_BASE_URL || 'https://precheckd.com').replace(/\/$/, '');
const hash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const urlFor = (token) => `${base()}/reference/${token}`;
const hasContact = (text) => scanText(text).some((m) => CONTACT_CODES.includes(m.code));
const candidateName = (c) => `${c.firstName || ''} ${c.lastName || ''}`.trim() || 'A PreCheckd member';

// Creates the request and emails the link. Returns { request } or { error }.
async function create(candidate, input) {
  const toName = clip(input.name, 100);
  const toEmail = clip(input.email, 200).toLowerCase();
  const relationship = ReferenceRequest.RELATIONSHIPS.includes(input.relationship) ? input.relationship : null;
  const message = clip(input.message, LIMITS.message);

  if (!toName) return { error: 'Please enter their name.' };
  if (!looksLikeEmail(toEmail)) return { error: 'Please enter a full email address, like name@company.com.' };
  if (!relationship) return { error: 'Please pick how you know them.' };
  if (candidate.email && String(candidate.email).trim().toLowerCase() === toEmail) return { error: 'That is your own email address. Please enter someone else.' };
  if (message && hasContact(message)) return { error: 'Please leave phone numbers, email addresses and links out of your message.' };

  // Never email someone who asked us to stop. The answer does not say why.
  if (await ReferenceRequest.exists({ toEmail, optOutAll: true })) return { error: 'We cannot send a request to that address. Please choose someone else.' };

  const dayAgo = new Date(Date.now() - DAY_MS);
  const [recent, open, dup] = await Promise.all([
    ReferenceRequest.countDocuments({ candidateId: candidate._id, createdAt: { $gte: dayAgo } }),
    ReferenceRequest.countDocuments({ candidateId: candidate._id, status: { $in: ['requested', 'pending', 'approved'] } }),
    ReferenceRequest.exists({ candidateId: candidate._id, toEmail, status: { $in: ['requested', 'pending', 'approved'] } })
  ]);
  if (dup) return { error: 'You have already asked that person.' };
  if (recent >= LIMITS.perDay) return { error: `You can send up to ${LIMITS.perDay} requests a day. Please try again tomorrow.` };
  if (open >= LIMITS.openMax) return { error: 'You have a lot of references already. Please hide or cancel some before asking more.' };

  const token = crypto.randomBytes(24).toString('base64url');
  const request = await ReferenceRequest.create({
    candidateId: candidate._id, toName, toEmail, relationship, message,
    tokenHash: hash(token), expiresAt: new Date(Date.now() + LIMITS.expireDays * DAY_MS), freeMail: isFreeMail(toEmail)
  });
  try {
    await require('./emailService').sendReferenceRequestEmail({
      to: toEmail, toName, candidateName: candidateName(candidate), message, url: urlFor(token), stopUrl: `${urlFor(token)}/stop`
    });
    request.sentAt = new Date();
    await request.save();
  } catch (e) {
    console.error('[references] could not send the request email:', e.message);
    await ReferenceRequest.deleteOne({ _id: request._id });
    return { error: 'We could not send that email. Please check the address and try again.' };
  }
  return { request, token };
}

// Looks a link up. Returns { request, state } where state is one of:
// ask | done | retracted | declined | closed | invalid
async function lookup(token) {
  if (!token || typeof token !== 'string' || token.length > 100) return { state: 'invalid' };
  const request = await ReferenceRequest.findOne({ tokenHash: hash(token) });
  if (!request) return { state: 'invalid' };
  if (request.status === 'declined') return { request, state: 'declined' };
  if (request.status === 'retracted') return { request, state: 'retracted' };
  if (['pending', 'approved', 'rejected'].includes(request.status)) return { request, state: 'done' };
  if (request.status === 'cancelled' || new Date(request.expiresAt) < new Date()) return { request, state: 'closed' };
  return { request, state: 'ask' };
}

// Checks what the writer typed. Returns { error } or { values }.
function checkInput(input) {
  const refName = clip(input.refName, 100), refTitle = clip(input.refTitle, 100), refOrg = clip(input.refOrg, 100);
  const about = clip(input.about, LIMITS.about), strength = clip(input.strength, LIMITS.strength), growth = clip(input.growth, LIMITS.growth);
  if (!refName || !refTitle) return { error: 'Please give your name and your job title.' };
  if (!about || !strength) return { error: 'Please answer the first two questions. The third is optional.' };
  if ([about, strength, growth, refOrg].some((t) => t && hasContact(t))) return { error: 'Please leave phone numbers, email addresses and links out of your answers.' };
  return { values: { refName, refTitle, refOrg, about, strength, growth } };
}

// The writer submits. Returns { error } or { request }.
async function write(token, input) {
  const found = await lookup(token);
  if (found.state !== 'ask') return { state: found.state };
  const checked = checkInput(input || {});
  if (checked.error) return { error: checked.error, request: found.request };
  const r = found.request;
  Object.assign(r, checked.values, { status: 'pending', submittedAt: new Date(), reviewedAt: null, retractedAt: null, hiddenByCandidate: false });
  await r.save();
  try {
    await require('./emailService').sendStaffAlertEmail({
      subject: 'A reference is waiting for review', headline: 'Someone wrote a reference',
      paragraphs: [`${r.refName}, ${r.refTitle}, wrote a reference that a candidate asked for. It stays hidden until you approve it.`],
      buttonUrl: `https://${process.env.ADMIN_HOSTNAME || 'admin.precheckd.com'}/reference-reviews`, buttonLabel: 'Review references'
    });
  } catch (e) { console.error('[references] staff alert failed:', e.message); }
  try {
    const Candidate = require('../models/Candidate');
    const c = await Candidate.findById(r.candidateId).select('slug');
    await require('./notifications').notify('candidate', r.candidateId, 'reference_written', 'Someone wrote you a reference', c ? `/candidate/${c.slug}/references` : '/');
    if (c) await require('./updates').referenceWritten(r.candidateId, c.slug, r._id);
  } catch (e) { /* a missing bell item must not undo the reference */ }
  return { request: r };
}

// The writer takes their reference back.
async function retract(token) {
  const found = await lookup(token);
  if (!found.request || !['done', 'retracted'].includes(found.state)) return null;
  const r = found.request;
  if (r.status !== 'retracted') { r.status = 'retracted'; r.retractedAt = new Date(); await r.save(); }
  return r;
}

// The writer says no, and asks never to be emailed by PreCheckd about references again.
async function decline(token) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const r = await ReferenceRequest.findOne({ tokenHash: hash(token) });
  if (!r) return null;
  // Everything this address was asked, anywhere, stops.
  await ReferenceRequest.updateMany({ toEmail: r.toEmail, status: 'requested' }, { $set: { status: 'declined', optOutAll: true } });
  r.optOutAll = true;
  if (r.status === 'requested') r.status = 'declined';
  await r.save();
  return r;
}

// One reminder per request, after a few days.
async function remind(candidate, id) {
  const r = await ReferenceRequest.findById(id);
  if (!r || String(r.candidateId) !== String(candidate._id)) return { error: 'Not found.' };
  if (r.status !== 'requested') return { error: 'That request is not waiting for an answer.' };
  if (r.reminderSentAt) return { error: 'You already sent a reminder.' };
  if (!r.sentAt || Date.now() - new Date(r.sentAt).getTime() < LIMITS.remindAfterDays * DAY_MS) return { error: `You can send a reminder ${LIMITS.remindAfterDays} days after the first email.` };
  // The link in the first email still works, but only its hash is stored, so a reminder makes a fresh link.
  const token = crypto.randomBytes(24).toString('base64url');
  r.tokenHash = hash(token);
  try {
    await require('./emailService').sendReferenceRequestEmail({
      to: r.toEmail, toName: r.toName, candidateName: candidateName(candidate), message: r.message, url: urlFor(token), stopUrl: `${urlFor(token)}/stop`, reminder: true
    });
  } catch (e) {
    console.error('[references] could not send the reminder:', e.message);
    return { error: 'We could not send that email. Please try again later.' };
  }
  r.reminderSentAt = new Date();
  await r.save();
  return { request: r };
}

async function cancel(candidate, id) {
  const r = await ReferenceRequest.findById(id);
  if (!r || String(r.candidateId) !== String(candidate._id)) return { error: 'Not found.' };
  if (r.status !== 'requested') return { error: 'Only a request still waiting for an answer can be cancelled.' };
  r.status = 'cancelled';
  await r.save();
  return { request: r };
}

// For the candidate's page: everything they asked, newest first, without the writer's details until it is live.
const forCandidate = (candidateId) => ReferenceRequest.find({ candidateId, status: { $nin: ['cancelled'] } }).sort({ createdAt: -1 });

module.exports = { LIMITS, create, lookup, write, retract, decline, remind, cancel, forCandidate, urlFor, checkInput };
