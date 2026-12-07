// Recruiter job-title test credits beyond the monthly allowance. Packs are no longer sold (Dec 7, Kent: "I'd rather handle
// those personally ... so they feel like they are getting something instead of being nickel and dimed"). A recruiter asks
// with a reason; staff approve an amount by hand (admin /credit-requests) and can leave a note the recruiter sees. Granted
// credits never expire (billing.testCreditsGranted) and are spent after the monthly allowance, like the old pack credits.
const CreditRequest = require('../models/CreditRequest');
const { notify } = require('./notifications');

const MAX_REQUEST = 10;
const fail = (code, msg) => Object.assign(new Error(msg || code), { code });

async function summary(recruiter) {
  const open = await CreditRequest.findOne({ recruiterId: recruiter._id, status: 'open' });
  const lastDecided = await CreditRequest.findOne({ recruiterId: recruiter._id, status: { $in: ['approved', 'declined'] } }).sort({ decidedAt: -1 });
  return { open, lastDecided };
}

async function requestMore(recruiter, amount, reason) {
  const n = Math.floor(Number(amount));
  const text = String(reason || '').trim().slice(0, 500);
  if (!(n >= 1 && n <= MAX_REQUEST)) throw fail('bad_amount', `Ask for 1 to ${MAX_REQUEST} credits.`);
  if (text.length < 5) throw fail('no_reason', 'Tell us briefly why you need them.');
  if (await CreditRequest.findOne({ recruiterId: recruiter._id, status: 'open' })) throw fail('open', 'You already have a request waiting.');
  const created = await CreditRequest.create({ recruiterId: recruiter._id, amount: n, reason: text });
  try {
    await require('./emailService').sendStaffAlertEmail({ subject: 'A recruiter asked for more test credits', headline: 'Credit request',
      paragraphs: [`${recruiter.firstName} ${recruiter.lastName || ''}`.trim() + ` (${recruiter.email}) asked for ${n} credit${n === 1 ? '' : 's'}: "${text}"`],
      buttonUrl: (process.env.ADMIN_BASE_URL || '') + '/credit-requests', buttonLabel: 'Review' });
  } catch (e) { console.error('Credit request alert failed:', e.message); }
  return created;
}

// Staff decision on a request row already loaded (candidateCredits.decide hands recruiter rows here).
async function decide(r, { grant, note }) {
  const Recruiter = require('../models/Recruiter');
  const g = Math.max(0, Math.min(MAX_REQUEST, Math.floor(Number(grant) || 0)));
  r.status = g > 0 ? 'approved' : 'declined';
  r.grantedAmount = g;
  r.staffNote = String(note || '').trim().slice(0, 500);
  r.decidedAt = new Date();
  await r.save();
  const rec = await Recruiter.findById(r.recruiterId);
  if (rec && g > 0) { rec.billing.testCreditsGranted = (rec.billing.testCreditsGranted || 0) + g; await rec.save(); }
  if (rec) {
    await notify('recruiter', rec._id, 'credits_decided',
      g > 0 ? `You now have ${g} more test credit${g === 1 ? '' : 's'}.${r.staffNote ? ' ' + r.staffNote : ''}` : `About your credit request.${r.staffNote ? ' ' + r.staffNote : ' We could not add credits this time.'}`,
      '/billing#credits');
  }
  return r;
}

module.exports = { summary, requestMore, decide, MAX_REQUEST };
