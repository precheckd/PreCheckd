// An instant staff email when a real person creates a candidate, recruiter or viewer account, so Kent hears about it
// the minute it happens instead of at the 7am digest. Goes to STAFF_ALERT_EMAIL through the same staff-alert mail as the
// other internal alerts.
//
// It never fires for: staff test accounts (NEW_MEMBERS_IGNORE, default @precheckd.com), or the "unverified claim" stubs
// a fraud report creates (those are not signups and never come through the signup routes anyway). The signup routes call
// this after the account is saved; a failure here is logged and never touches the signup.
const nm = require('./newMembers');

// Pure: should this account get an alert?
function shouldAlert(kind, doc, ignore = nm.ignoreList()) {
  if (!doc || !doc.email) return false;
  if (nm.isIgnored(doc.email, ignore)) return false;
  if (kind === 'recruiter' && doc.accountTier === 'unverified_claim') return false;
  return true;
}

// Pure: the email's subject and lines.
function buildAlert(kind, doc, now = new Date(), base = process.env.ADMIN_HOSTNAME ? `https://${process.env.ADMIN_HOSTNAME}` : 'https://admin.precheckd.com') {
  const row = nm.describeMember(kind, doc, now);
  const what = kind === 'recruiter' && doc.accountTier === 'viewer' ? 'recruiter (viewer invite)' : kind;
  const who = row.company ? `${row.name} (${row.company})` : row.name;
  return {
    subject: `New ${what} signup: ${who}`,
    headline: `New ${what} signup`,
    paragraphs: [
      `${row.name} · ${row.email}${row.company ? ' · ' + row.company : ''}`,
      `Joined ${nm.fmtWhen(row.createdAt)} ET · source: ${row.source || 'untagged'}`,
      `Done so far: ${row.steps.map((s) => `${s.done ? '✓' : '○'} ${s.label}`).join('  ')}`,
    ],
    buttonUrl: `${base}${row.link}`,
    buttonLabel: 'Open their record',
  };
}

// Sends (or skips) the alert. Never throws.
async function notifyNewSignup(kind, doc, { send, ignore, now } = {}) {
  try {
    if (!shouldAlert(kind, doc, ignore)) return { sent: false };
    const mail = buildAlert(kind, doc, now);
    await (send || require('./emailService').sendStaffAlertEmail)(mail);
    return { sent: true };
  } catch (err) {
    console.error('[signup alert] failed:', err);
    return { sent: false, error: true };
  }
}

module.exports = { shouldAlert, buildAlert, notifyNewSignup };
