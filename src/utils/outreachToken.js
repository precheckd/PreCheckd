// Signed link for the recipient's choices on an outreach email. The token is
// "<outreachMessageId>.<signature>"; it only ever works for that one message,
// so it can't be forged or used to act on anyone else's.
const crypto = require('crypto');

function secret() { return process.env.SESSION_SECRET || 'dev-secret-key'; }
function sign(id) { return crypto.createHmac('sha256', secret()).update(`outreach-choice:${id}`).digest('hex').slice(0, 32); }

function makeOutreachToken(id) { return `${id}.${sign(String(id))}`; }

// Returns the outreach message id for a valid token, else null.
function readOutreachToken(token) {
  const [id, signature] = String(token || '').split('.');
  if (!id || !signature || !/^[a-f0-9]{24}$/i.test(id)) return null;
  const expected = Buffer.from(sign(id));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  return id;
}

function outreachChoiceUrl(id) {
  return `${process.env.APP_BASE_URL || 'https://precheckd.com'}/outreach/choice/${makeOutreachToken(id)}`;
}

// Same idea for a member's own email (candidate compose). A different prefix
// keeps the two kinds of token from being swapped for each other.
function signMail(id) { return crypto.createHmac('sha256', secret()).update(`mail-choice:${id}`).digest('hex').slice(0, 32); }

function readMailToken(token) {
  const [id, signature] = String(token || '').split('.');
  if (!id || !signature || !/^[a-f0-9]{24}$/i.test(id)) return null;
  const expected = Buffer.from(signMail(id));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  return id;
}

function mailChoiceUrl(id) {
  return `${process.env.APP_BASE_URL || 'https://precheckd.com'}/outreach/m/${id}.${signMail(String(id))}`;
}

// And for the "get verified" invitation (a candidate asked a sender to get verified). Its own prefix again.
function signVerify(id) { return crypto.createHmac('sha256', secret()).update(`verify-invite:${id}`).digest('hex').slice(0, 32); }

function readVerifyToken(token) {
  const [id, signature] = String(token || '').split('.');
  if (!id || !signature || !/^[a-f0-9]{24}$/i.test(id)) return null;
  const expected = Buffer.from(signVerify(id));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  return id;
}

function verifyChoiceUrl(id) {
  return `${process.env.APP_BASE_URL || 'https://precheckd.com'}/outreach/v/${id}.${signVerify(String(id))}`;
}

module.exports = { makeOutreachToken, readOutreachToken, outreachChoiceUrl, readMailToken, mailChoiceUrl, readVerifyToken, verifyChoiceUrl };
