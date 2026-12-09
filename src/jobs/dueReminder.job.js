const cron = require('node-cron');
const env = require('../config/env');
const dueService = require('../modules/due/due.service');
const notificationService = require('../modules/notification/notification.service');
const logger = require('../utils/logger');

async function runDueReminders() {
  await dueService.markOverdueDues();
  const dueListers = await dueService.getDuesByCustomer();

  let sentCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const loanDueGroup of dueListers) {
    try {
      const res = await notificationService.sendDailyLoanDueNotification(loanDueGroup);
      if (res?.skipped) skippedCount += 1;
      else if (res?.smsStatus === 'FAILED') failedCount += 1;
      else sentCount += 1;
    } catch (err) {
      failedCount += 1;
      logger.error(
        `Daily due SMS failed for ${loanDueGroup.customerName} (${loanDueGroup.loanNumber || loanDueGroup.loanId}): ${err.message}`
      );
    }
  }

  logger.info(
    `Daily due SMS job completed: ${dueListers.length} loan(s), ${sentCount} processed, ${skippedCount} skipped, ${failedCount} failed.`
  );
  return { total: dueListers.length, sentCount, skippedCount, failedCount };
}

function scheduleDueReminderJob() {
  cron.schedule(
    env.SMS_DAILY_CRON,
    () => {
      runDueReminders().catch((err) => logger.error(`Due reminder job failed: ${err.message}`));
    },
    { timezone: env.SMS_TIMEZONE }
  );
  logger.info(`Due reminder job scheduled (${env.SMS_DAILY_CRON} ${env.SMS_TIMEZONE}).`);
}

module.exports = { scheduleDueReminderJob, runDueReminders };
