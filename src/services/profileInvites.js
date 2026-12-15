// "Send your profile to a recruiter": a candidate invites a recruiter they already know.
//
// Kent's rules (Dec 15): the recruiter becomes a free, lifetime "viewer" (verified email + phone, no ID check, no payment)
// who sees only the candidates who invited them and the messages with them. Everything else points at "verify and pay".
// Each candidate has one invite code. It is in the emailed link, and a recruiter who already has an account can type it
// into their list later to add another candidate. The candidate can see everyone who has access, remove anyone, and
// replace the code. Video, interview answers and the resume still need the candidate's approval, as for any connection.
//
// An invitation is the candidate's own choice to share with a named person, so it is treated as an accepted connection
// (ConnectionRequest status 'accepted', viaInvite true). That way messaging, notes and ending a connection all work
// without a second system.
const crypto = require('crypto');
const Candidate = require('../models/Candidate');
const Recruiter = require('../models/Recruiter');
const ConnectionRequest = require('../models/ConnectionRequest');
const ProfileInvite = require('../models/ProfileInvite');
const membership = require('./membership');
const { isBlockedEmailDomain } = require('../utils/blockedEmailDomains');
const { scanText } = require('../utils/textScan');
const { looksLikeEmail } = require('./jobContacts');

const LIMITS = { perDay: 5, openMax: 40, message: 300, expireDays: 180, codeTriesPerHour: 10 };
const DAY_MS = 24 * 60 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const CONTACT_CODES = ['email', 'phone', 'link', 'off_platform'];
const clip = (v, n) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, n);
const base = () => (process.env.APP_BASE_URL || 'https://precheckd.com').replace(/\/$/, '');
const hash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const urlFor = (token) => `${base()}/viewer/i/${token}`;
const candidateName = (c) => `${c.firstName || ''} ${c.lastName || ''}`.trim() || 'A PreCheckd member';
const hasContact = (text) => scanText(text).some((m) => CONTACT_CODES.includes(m.code));

// ---- the code ----

function makeCode() {
  let out = '';
  const bytes = crypto.randomBytes(8);
  for (let i = 0; i < 8; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}
// What people type: any case, with or without the dash or spaces.
const normalizeCode = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
const prettyCode = (code) => (code ? `${code.slice(0, 4)}-${code.slice(4)}` : '');

async function ensureCode(candidate) {
  if (candidate.inviteCode) return candidate.inviteCode;
  for (let i = 0; i < 5; i += 1) {
    try {
      candidate.inviteCode = makeCode();
      candidate.inviteCodeCreatedAt = new Date();
      await candidate.save();
      return candidate.inviteCode;
    } catch (e) {
      if (e && e.code === 11000) continue; // the (very unlikely) duplicate: try another
      throw e;
    }
  }
  throw new Error('Could not make an invite code');
}

// A new code. The old one stops working for adding people; everyone already added keeps access until removed.
async function regenerateCode(candidate) {
  candidate.inviteCode = null;
  await candidate.save();
  return ensureCode(candidate);
}

// ---- who may share ----

function sharingBlocked(candidate) {
  if (!candidate.isPhoneVerified || !candidate.isIdentityVerified) return 'Finish verifying your phone and identity first. Recruiters should only see a profile that is verified.';
  if (membership.isLapsed(candidate)) return 'Your membership is not active, so your profile cannot be shared right now.';
  return null;
}

// ---- sending an invitation ----

// Returns { invite } or { error }.
async function create(candidate, input) {
  const blocked = sharingBlocked(candidate);
  if (blocked) return { error: blocked };
  const toName = clip(input.name, 100);
  const toEmail = clip(input.email, 200).toLowerCase();
  const message = clip(input.message, LIMITS.message);

  if (input.consent !== 'yes' && input.consent !== true) return { error: 'Please tick the box to confirm you want this person to see your profile.' };
  if (!toName) return { error: 'Please enter their name.' };
  if (!looksLikeEmail(toEmail)) return { error: 'Please enter a full email address, like name@company.com.' };
  if (candidate.email && String(candidate.email).trim().toLowerCase() === toEmail) return { error: 'That is your own email address.' };
  if (isBlockedEmailDomain(toEmail)) return { error: 'Please use their company email address. Personal email addresses (Gmail, Yahoo, Outlook and similar) cannot be used for recruiters.' };
  if (message && hasContact(message)) return { error: 'Please leave phone numbers, email addresses and links out of your message.' };

  // Never email someone who asked us to stop. The answer does not say why.
  if (await ProfileInvite.exists({ toEmail, optOutAll: true })) return { error: 'We cannot send an invitation to that address. Please choose someone else.' };

  const existing = await Recruiter.findOne({ email: toEmail }).select('_id isSuspended');
  if (existing && existing.isSuspended) return { error: 'We cannot send an invitation to that address. Please choose someone else.' };
  if (!existing && await Candidate.exists({ email: toEmail })) return { error: 'We cannot send an invitation to that address. Please choose someone else.' };
  if (existing && await ConnectionRequest.exists({ candidateId: candidate._id, recruiterId: existing._id, status: 'accepted' })) {
    return { error: 'That recruiter can already see your profile.' };
  }

  const dayAgo = new Date(Date.now() - DAY_MS);
  const [recent, open, dup] = await Promise.all([
    ProfileInvite.countDocuments({ candidateId: candidate._id, createdAt: { $gte: dayAgo } }),
    ProfileInvite.countDocuments({ candidateId: candidate._id, status: 'sent' }),
    ProfileInvite.exists({ candidateId: candidate._id, toEmail, status: 'sent' })
  ]);
  if (dup) return { error: 'You have already invited that person. Cancel the first invitation if you want to send a new one.' };
  if (recent >= LIMITS.perDay) return { error: `You can send up to ${LIMITS.perDay} invitations a day. Please try again tomorrow.` };
  if (open >= LIMITS.openMax) return { error: 'You have a lot of open invitations. Please cancel some before sending more.' };

  const code = await ensureCode(candidate);
  const token = crypto.randomBytes(24).toString('base64url');
  const invite = await ProfileInvite.create({
    candidateId: candidate._id, toName, toEmail, message, tokenHash: hash(token),
    existingAccount: Boolean(existing), expiresAt: new Date(Date.now() + LIMITS.expireDays * DAY_MS)
  });
  try {
    await require('./emailService').sendProfileInviteEmail({
      to: toEmail, toName, candidateName: candidateName(candidate), message, url: urlFor(token), stopUrl: `${urlFor(token)}/stop`,
      code: prettyCode(code), existingAccount: Boolean(existing)
    });
    invite.sentAt = new Date();
    await invite.save();
  } catch (e) {
    console.error('[profile invites] could not send the invitation:', e.message);
    await ProfileInvite.deleteOne({ _id: invite._id });
    return { error: 'We could not send that email. Please check the address and try again.' };
  }
  return { invite, token };
}

// Looks a link up. Returns { invite, state } with state one of: open | joined | closed | stopped | invalid
async function lookup(token) {
  if (!token || typeof token !== 'string' || token.length > 100) return { state: 'invalid' };
  const invite = await ProfileInvite.findOne({ tokenHash: hash(token) });
  if (!invite) return { state: 'invalid' };
  if (invite.status === 'stopped') return { invite, state: 'stopped' };
  if (invite.status === 'cancelled' || new Date(invite.expiresAt) < new Date()) return { invite, state: 'closed' };
  if (invite.status === 'joined') return { invite, state: 'joined' };
  return { invite, state: 'open' };
}

// The recruiter says no and asks never to be emailed about invitations again.
async function stop(token) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const inv = await ProfileInvite.findOne({ tokenHash: hash(token) });
  if (!inv) return null;
  await ProfileInvite.updateMany({ toEmail: inv.toEmail }, { $set: { optOutAll: true } });
  await ProfileInvite.updateMany({ toEmail: inv.toEmail, status: 'sent' }, { $set: { status: 'stopped' } });
  return inv;
}

async function cancel(candidate, id) {
  const inv = await ProfileInvite.findById(id);
  if (!inv || String(inv.candidateId) !== String(candidate._id)) return { error: 'Not found.' };
  if (inv.status !== 'sent') return { error: 'Only an invitation that is still waiting can be cancelled.' };
  inv.status = 'cancelled';
  await inv.save();
  return { invite: inv };
}

// ---- giving a recruiter access ----

// Puts the candidate on the recruiter's list. viaToken means the candidate sent this person a personal link, which is
// enough to bring back a connection that was ended or declined; a typed code is not.
// Returns { connection, already } or { error }.
async function connect(recruiter, candidate, { viaToken = false } = {}) {
  if (!recruiter || recruiter.isSuspended) return { error: 'This account cannot add candidates.' };
  if (!recruiter.isPhoneVerified) return { error: 'Please verify your phone number first.' };
  const blocked = sharingBlocked(candidate);
  if (blocked) return { error: 'That candidate is not sharing their profile right now.' };

  const rows = await ConnectionRequest.find({ candidateId: candidate._id, recruiterId: recruiter._id }).sort({ createdAt: -1 });
  const accepted = rows.find((r) => r.status === 'accepted');
  if (accepted) return { connection: accepted, already: true };

  const latest = rows[0] || null;
  const now = new Date();
  if (latest && latest.status === 'pending') {
    latest.status = 'accepted'; latest.respondedAt = now; latest.viaInvite = true;
    await latest.save();
    return { connection: latest };
  }
  if (latest && ['ended', 'declined'].includes(latest.status)) {
    if (!viaToken) return { error: 'That connection was ended. Ask the candidate to send you a new invitation.' };
    Object.assign(latest, { status: 'accepted', respondedAt: now, viaInvite: true, endedAt: null, endedBy: null, endReason: null, endNote: '' });
    await latest.save();
    return { connection: latest };
  }
  const connection = await ConnectionRequest.create({
    candidateId: candidate._id, recruiterId: recruiter._id, status: 'accepted', initiatedBy: 'candidate', respondedAt: now, viaInvite: true,
    expiresAt: new Date(now.getTime() + 365 * DAY_MS)
  });
  return { connection };
}

async function notifyJoined(candidate, recruiter) {
  try {
    const name = `${recruiter.firstName || ''} ${recruiter.lastName || ''}`.trim() || 'A recruiter';
    await require('./notifications').notify('candidate', candidate._id, 'invite_joined', `${name} can now see your profile and message you`, `/candidate/${candidate.slug}/share`);
  } catch (e) { /* a missing bell item must not undo the connection */ }
}

// The recruiter used the emailed link (after verifying their phone). Returns { connection } or { error }.
async function joinWithToken(recruiter, token) {
  const found = await lookup(token);
  if (!['open', 'joined'].includes(found.state)) return { error: 'This invitation is no longer open.' };
  const inv = found.invite;
  if (String(recruiter.email).toLowerCase() !== inv.toEmail) return { error: 'Please log in with the email address the invitation was sent to.' };
  const candidate = await Candidate.findById(inv.candidateId);
  if (!candidate) return { error: 'This invitation is no longer open.' };
  const result = await connect(recruiter, candidate, { viaToken: true });
  if (result.error) return result;
  if (inv.status !== 'joined') {
    inv.status = 'joined'; inv.joinedAt = new Date(); inv.recruiterId = recruiter._id;
    await inv.save();
    if (!result.already) await notifyJoined(candidate, recruiter);
  }
  return result;
}

// ---- adding by code (recruiters who already have an account) ----

const tries = new Map(); // recruiterId -> timestamps (ms). Resets on restart; fine for a limit this small.
function tooManyTries(recruiterId) {
  const now = Date.now();
  const list = (tries.get(String(recruiterId)) || []).filter((t) => t > now - 60 * 60 * 1000);
  const blocked = list.length >= LIMITS.codeTriesPerHour;
  if (!blocked) list.push(now);
  tries.set(String(recruiterId), list);
  return blocked;
}
setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [k, list] of tries) if (!list.some((t) => t > cutoff)) tries.delete(k);
}, 60 * 60 * 1000).unref();

// Returns { connection, candidate, already } or { error }.
async function addByCode(recruiter, rawCode) {
  if (tooManyTries(recruiter._id)) return { error: 'Too many tries. Please wait a while and try again.' };
  const code = normalizeCode(rawCode);
  if (code.length !== 8) return { error: 'That code does not look right. It has 8 letters and numbers, like ABCD-2345.' };
  const candidate = await Candidate.findOne({ inviteCode: code });
  if (!candidate) return { error: 'We could not find that code. Please check it and try again.' };
  const result = await connect(recruiter, candidate);
  if (result.error) return result;
  if (!result.already) await notifyJoined(candidate, recruiter);
  return { ...result, candidate };
}

// ---- the candidate's side ----

// The candidate takes a recruiter off their list. Messages stay in the history; nothing new can be sent.
async function removeAccess(candidate, connectionId) {
  const c = await ConnectionRequest.findById(connectionId);
  if (!c || String(c.candidateId) !== String(candidate._id) || !c.viaInvite) return { error: 'Not found.' };
  if (c.status !== 'accepted') return { error: 'That recruiter no longer has access.' };
  Object.assign(c, { status: 'ended', endedAt: new Date(), endedBy: 'candidate', endReason: 'removed_from_share' });
  await c.save();
  return { connection: c };
}

// Everything the candidate's share page shows.
async function forCandidate(candidate) {
  const [invites, people] = await Promise.all([
    ProfileInvite.find({ candidateId: candidate._id, status: { $in: ['sent', 'joined', 'stopped'] } }).sort({ createdAt: -1 }).limit(50),
    ConnectionRequest.find({ candidateId: candidate._id, viaInvite: true, status: 'accepted' }).sort({ respondedAt: -1 }).populate('recruiterId', 'firstName lastName company email accountTier isIdentityVerified')
  ]);
  return { code: prettyCode(candidate.inviteCode), invites, people: people.filter((p) => p.recruiterId) };
}

module.exports = {
  LIMITS, makeCode, normalizeCode, prettyCode, ensureCode, regenerateCode, sharingBlocked,
  create, lookup, stop, cancel, connect, joinWithToken, addByCode, removeAccess, forCandidate, urlFor
};
