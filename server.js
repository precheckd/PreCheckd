require('dotenv').config();
require('./src/config/demo').lockDown();
const app = require('./src/app');
const { connectDatabase } = require('./src/config/database');
const { startMessageDigestJob } = require('./src/jobs/messageDigestJob');
const { startCertExpiryJob } = require('./src/jobs/certExpiryJob');
const { startSkillRemindersJob } = require('./src/jobs/skillRemindersJob');
const { startWeeklyEmailJob } = require('./src/jobs/weeklyEmailJob');
const { startApplicantDigestJob } = require('./src/jobs/applicantDigestJob');
const { startOutcomeReminderJob } = require('./src/jobs/outcomeReminderJob');
const { startConnectionSurveyJob } = require('./src/jobs/connectionSurveyJob');
const { startFreeYearJob } = require('./src/jobs/freeYearJob');
const { startNewMembersDigestJob } = require('./src/jobs/newMembersDigestJob');
const { startAutoCasesJob } = require('./src/jobs/autoCasesJob');

const PORT = process.env.PORT || 3000;

async function start() {
  await connectDatabase();
  app.listen(PORT, () => {
    console.log(`PreCheckd app listening on port ${PORT}`);
  });
  // The demo never sends email or runs reminders; a nightly script resets its data instead.
  if (require('./src/config/demo').enabled()) return;
  startMessageDigestJob();
  startCertExpiryJob();
  startSkillRemindersJob();
  startWeeklyEmailJob();
  startApplicantDigestJob();
  startOutcomeReminderJob();
  startConnectionSurveyJob();
  startFreeYearJob();
  startNewMembersDigestJob();
  startAutoCasesJob();
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
