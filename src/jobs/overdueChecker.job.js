const cron = require('node-cron');
const env = require('../config/env');
const dueService = require('../modules/due/due.service');
const logger = require('../utils/logger');

async function runOverdueChecker() {
  const result = await dueService.markOverdueDues();
  logger.info(`Overdue checker synced ${result.updatedCount} due(s).`);
  return result;
}

function scheduleOverdueCheckerJob() {
  // Run on startup to heal and sync overdue/active statuses immediately
  runOverdueChecker().catch((err) =>
    logger.error(`Initial overdue checker failed: ${err.message}`)
  );

  // Sync overdue statuses daily at midnight IST (SMS alerts are dispatched at 09:00 IST by dueReminder.job.js)
  cron.schedule(
    '0 0 * * *',
    () => {
      runOverdueChecker().catch((err) => logger.error(`Overdue checker job failed: ${err.message}`));
    },
    { timezone: env.SMS_TIMEZONE }
  );
  logger.info(`Overdue checker job scheduled (daily 00:00 ${env.SMS_TIMEZONE}).`);
}

module.exports = { scheduleOverdueCheckerJob, runOverdueChecker };
