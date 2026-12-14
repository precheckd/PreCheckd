// Sends Kent the daily "who joined" email on a timer inside the web process. Checks every 30 minutes; the service only
// sends from 7am Eastern and only once a day. DISABLE_JOBS=true turns the timer off; NEW_MEMBERS_DIGEST=off turns off just this
// email (use it on the staging service so Kent does not get two).
const { runNewMembersDigest } = require('../services/newMembers');

const CHECK_INTERVAL_MS = 30 * 60 * 1000;
const STARTUP_DELAY_MS = 150 * 1000;

function startNewMembersDigestJob() {
  if (process.env.DISABLE_JOBS === 'true' || process.env.NEW_MEMBERS_DIGEST === 'off') return null;
  const tick = async () => {
    try {
      const r = await runNewMembersDigest();
      if (r.sent) console.log('[jobs] new members digest sent');
    } catch (err) { console.error('[jobs] new members digest failed:', err); }
  };
  setTimeout(tick, STARTUP_DELAY_MS).unref();
  const timer = setInterval(tick, CHECK_INTERVAL_MS);
  timer.unref();
  return timer;
}

module.exports = { startNewMembersDigestJob };
