// Opens verification cases for candidates who have finished signing up, on a timer inside the web process (every 15
// minutes). The service decides who qualifies; see services/autoCases.js. DISABLE_JOBS=true or AUTO_CASES=off turns it off.
const { startReadyCases } = require('../services/autoCases');

const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const STARTUP_DELAY_MS = 180 * 1000;

function startAutoCasesJob() {
  if (process.env.DISABLE_JOBS === 'true' || process.env.AUTO_CASES === 'off') return null;
  const tick = async () => {
    try {
      const r = await startReadyCases();
      if (r.started) console.log(`[jobs] auto cases: started=${r.started} candidates=${r.candidates}`);
    } catch (err) { console.error('[jobs] auto cases failed:', err); }
  };
  setTimeout(tick, STARTUP_DELAY_MS).unref();
  const timer = setInterval(tick, CHECK_INTERVAL_MS);
  timer.unref();
  return timer;
}

module.exports = { startAutoCasesJob };
