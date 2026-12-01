const app = require('./app');
const env = require('./config/env');
const logger = require('./utils/logger');
const prisma = require('./config/database');

const { scheduleDueReminderJob } = require('./jobs/dueReminder.job');
const { scheduleOverdueCheckerJob } = require('./jobs/overdueChecker.job');
const { scheduleBackupJob } = require('./jobs/backupScheduler.job');

const server = app.listen(env.PORT, '0.0.0.0', () => {
  logger.info(`Finance App backend listening on port ${env.PORT} [${env.NODE_ENV}]`);
  logger.info(`Swagger docs: http://localhost:${env.PORT}/api-docs`);

  scheduleDueReminderJob();
  scheduleOverdueCheckerJob();
  scheduleBackupJob();

  // Auto-ensure required columns exist before startup cleanup runs
  Promise.all([
    prisma.$executeRawUnsafe('ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "canEdit" BOOLEAN DEFAULT false;'),
    prisma.$executeRawUnsafe('ALTER TABLE "dues" ADD COLUMN IF NOT EXISTS "billNumber" INTEGER;'),
    prisma.$executeRawUnsafe('ALTER TABLE "loans" ADD COLUMN IF NOT EXISTS "borrowerName" TEXT;'),
    prisma.$executeRawUnsafe('ALTER TABLE "loans" ADD COLUMN IF NOT EXISTS "borrowerPhone" TEXT;'),
  ])
    .then(() =>
      prisma.$executeRawUnsafe(`
        UPDATE "loans" l
        SET
          "borrowerName" = COALESCE(l."borrowerName", c."name"),
          "borrowerPhone" = COALESCE(l."borrowerPhone", c."phone")
        FROM "customers" c
        WHERE l."customerId" = c."id"
          AND (l."borrowerName" IS NULL OR l."borrowerPhone" IS NULL);
      `)
    )
    .catch((err) => {
      logger.warn(`Column check warning: ${err.message}`);
    })
    .then(() => {
      const { cleanupInvalidLoans } = require('./modules/admin/admin.service');
      return cleanupInvalidLoans();
    })
    .then((res) => {
      if (res && (res.deletedLoansCount > 0 || res.deletedCustomersCount > 0)) {
        logger.info(`Startup cleanup: removed ${res.deletedLoansCount} invalid loans and ${res.deletedCustomersCount} orphaned customers`);
      }
    })
    .catch((err) => {
      logger.warn(`Startup cleanup warning: ${err.message}`);
    });
});

async function shutdown(signal) {
  logger.info(`Received ${signal}, shutting down gracefully...`);
  server.close(async () => {
    await prisma.$disconnect();
    logger.info('Shutdown complete.');
    process.exit(0);
  });
  // Force exit if not closed within 10s
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  logger.error(`Unhandled rejection: ${reason}`);
});
process.on('uncaughtException', (err) => {
  logger.error(`Uncaught exception: ${err.message}`, { stack: err.stack });
  process.exit(1);
});
