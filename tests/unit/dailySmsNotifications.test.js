jest.mock('../../src/config/database', () => require('../mocks/prismaMock'));
jest.mock('node-cron', () => ({ schedule: jest.fn() }));

const cron = require('node-cron');
const prisma = require('../../src/config/database');
const dueReminderTemplate = require('../../src/modules/notification/templates/dueReminder.template');
const overdueTemplate = require('../../src/modules/notification/templates/overdue.template');
const dateHelper = require('../../src/utils/dateHelper');
const smsService = require('../../src/modules/notification/channels/sms.service');
const notificationService = require('../../src/modules/notification/notification.service');
const dueService = require('../../src/modules/due/due.service');
const { scheduleDueReminderJob, runDueReminders } = require('../../src/jobs/dueReminder.job');
const { scheduleOverdueCheckerJob } = require('../../src/jobs/overdueChecker.job');

describe('Customized SMS Templates & Daily IST Auto-SMS', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('dueReminderTemplate formats finance name, loan number, principal, pending due, and IST date', () => {
    const result = dueReminderTemplate({
      customerName: 'Sakthi',
      amount: 1500,
      dueDate: new Date('2026-12-08T00:00:00.000Z'),
      daysUntilDue: 0,
      financeName: 'OM Finance',
      loanNumber: 'LN-058',
      principal: 5000,
      dueNumber: 6,
    });

    expect(result.message).toContain('OM Finance: Hi Sakthi');
    expect(result.message).toContain('Loan #LN-058');
    expect(result.message).toContain('Principal: ₹5,000.00');
    expect(result.message).toContain('Pending Due: #6');
    expect(result.message).toContain('Total Due: ₹1,500.00');
    expect(result.message).toContain('due today, 08 Dec 2026');
    expect(result.subject).toBe('OM Finance - Payment Due Reminder');
  });

  test('overdueTemplate lists multiple sorted pending dues and overdue days', () => {
    const result = overdueTemplate({
      customerName: 'Vijay',
      amount: 3500,
      overdueDays: 7,
      dueDate: new Date('2026-12-01T00:00:00.000Z'),
      financeName: 'OM Finance',
      loanNumber: 'LN-012',
      principal: 15000,
      pendingDueNumbers: [6, 4, 5],
    });

    expect(result.message).toContain('OM Finance: Hi Vijay');
    expect(result.message).toContain('Loan #LN-012');
    expect(result.message).toContain('Principal: ₹15,000.00');
    expect(result.message).toContain('Pending Dues: #4, #5, #6');
    expect(result.message).toContain('Total Due: ₹3,500.00');
    expect(result.message).toContain('overdue by 7 day(s) since 01 Dec 2026');
  });

  test('dateHelper computes exact IST day boundaries regardless of host timezone', () => {
    // 2026-12-08 00:30 IST === 2026-12-07 19:00 UTC
    const earlyMorningIST = new Date('2026-12-07T19:00:00.000Z');
    const istStart = dateHelper.startOfISTDay(earlyMorningIST);
    const istEnd = dateHelper.endOfISTDay(earlyMorningIST);

    expect(istStart.toISOString()).toBe('2026-12-07T18:30:00.000Z');
    expect(istEnd.toISOString()).toBe('2026-12-08T18:29:59.999Z');
    expect(dateHelper.formatISTDate(earlyMorningIST)).toBe('08 Dec 2026');
    expect(dateHelper.istDaysBetween('2026-12-05T00:00:00.000Z', earlyMorningIST)).toBe(3);
  });

  test('normalizeIndianPhone handles plain 10-digit, 91-prefixed, and +91 spaced numbers', () => {
    expect(smsService.normalizeIndianPhone('8015810364')).toEqual({
      tenDigits: '8015810364',
      withCountryCode: '918015810364',
      e164: '+918015810364',
    });
    expect(smsService.normalizeIndianPhone('91 90806 59626')).toEqual({
      tenDigits: '9080659626',
      withCountryCode: '919080659626',
      e164: '+919080659626',
    });
    expect(smsService.normalizeIndianPhone('+91 81225 04829')).toEqual({
      tenDigits: '8122504829',
      withCountryCode: '918122504829',
      e164: '+918122504829',
    });
  });

  test('sendOverdueNotice sends SMS with remaining balance after partial payment', async () => {
    const smsSpy = jest.spyOn(smsService, 'send').mockResolvedValueOnce({ status: 'SENT' });
    prisma.notification.create.mockResolvedValueOnce({ id: 'notif-1' });

    const res = await notificationService.sendOverdueNotice(
      { id: 'cust-1', name: 'Dheeran', phone: '91 90806 59626' },
      {
        id: 'due-1',
        dueNumber: 6,
        dueDate: new Date('2026-12-01T00:00:00.000Z'),
        amount: 1500,
        paidAmount: 1000,
        loan: { loanNumber: 'LN-058', principal: 5000 },
      },
      7
    );

    expect(smsSpy).toHaveBeenCalledTimes(1);
    expect(res.message).toContain('Total Due: ₹500.00');
    expect(res.message).toContain('Pending Due: #6');
    expect(prisma.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          customerId: 'cust-1',
          channel: 'SMS',
          type: 'OVERDUE',
          status: 'SENT',
        }),
      })
    );
    smsSpy.mockRestore();
  });

  test('sendDailyLoanDueNotification skips if already SENT today in IST', async () => {
    prisma.notification.findMany.mockResolvedValueOnce([
      {
        id: 'already-sent-1',
        message: 'OM Finance: Hi Sakthi, Loan #LN-058 (Principal: ₹5,000.00) - Pending Dues: #4, #5, Total Due: ₹2,500.00',
        sentAt: new Date(),
      },
    ]);
    const smsSpy = jest.spyOn(smsService, 'send');

    const res = await notificationService.sendDailyLoanDueNotification({
      customerId: 'cust-1',
      customerName: 'Sakthi',
      customerPhone: '8015810364',
      loanNumber: 'LN-058',
      principal: 5000,
      pendingCount: 2,
      pendingDueNumbers: [4, 5],
      totalAmount: 2500,
      oldestDueDate: new Date('2026-12-01T00:00:00.000Z'),
    });

    expect(res).toEqual({ skipped: true, reason: 'Already sent today (IST)' });
    expect(smsSpy).not.toHaveBeenCalled();
    smsSpy.mockRestore();
  });

  test('sendDailyLoanDueNotification reminds 1 pending due only once until next due arrives', async () => {
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    prisma.notification.findMany.mockResolvedValueOnce([
      {
        id: 'prev-single-1',
        message: 'OM Finance: Hi Sakthi, Loan #LN-058 (Principal: ₹5,000.00) - Pending Due: #6, Total Due: ₹1,500.00',
        sentAt: twoDaysAgo,
      },
    ]);
    const smsSpy = jest.spyOn(smsService, 'send');

    const resSkipped = await notificationService.sendDailyLoanDueNotification({
      customerId: 'cust-1',
      customerName: 'Sakthi',
      customerPhone: '8015810364',
      loanNumber: 'LN-058',
      principal: 5000,
      pendingCount: 1,
      pendingDueNumbers: [6],
      totalAmount: 1500,
      oldestDueDate: new Date('2026-12-01T00:00:00.000Z'),
    });

    expect(resSkipped).toEqual({ skipped: true, reason: 'Single pending due already reminded once' });
    expect(smsSpy).not.toHaveBeenCalled();

    // When Due #7 becomes the single pending due (and #6 was paid), it should remind again
    prisma.notification.findMany.mockResolvedValueOnce([
      {
        id: 'prev-single-1',
        message: 'OM Finance: Hi Sakthi, Loan #LN-058 (Principal: ₹5,000.00) - Pending Due: #6, Total Due: ₹1,500.00',
        sentAt: twoDaysAgo,
      },
    ]);
    smsSpy.mockResolvedValueOnce({ status: 'SENT' });
    prisma.notification.create.mockResolvedValueOnce({ id: 'new-single-7' });

    const resSent = await notificationService.sendDailyLoanDueNotification({
      customerId: 'cust-1',
      customerName: 'Sakthi',
      customerPhone: '8015810364',
      loanNumber: 'LN-058',
      principal: 5000,
      pendingCount: 1,
      pendingDueNumbers: [7],
      totalAmount: 1500,
      oldestDueDate: new Date('2026-12-08T00:00:00.000Z'),
    });

    expect(resSent.smsStatus).toBe('SENT');
    expect(resSent.message).toContain('Pending Due: #7');
    smsSpy.mockRestore();
  });

  test('sendDailyLoanDueNotification limits 2+ pending dues to twice a week (>= 3 days apart)', async () => {
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const sixDaysAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
    const smsSpy = jest.spyOn(smsService, 'send');

    // Cooldown (< 3 days since last SMS)
    prisma.notification.findMany.mockResolvedValueOnce([
      {
        id: 'recent-2d',
        message: 'OM Finance: Hi Sakthi, Loan #LN-058 (Principal: ₹5,000.00) - Pending Dues: #4, #5, Total Due: ₹2,500.00',
        sentAt: twoDaysAgo,
      },
    ]);
    const resCooldown = await notificationService.sendDailyLoanDueNotification({
      customerId: 'cust-1',
      customerName: 'Sakthi',
      customerPhone: '8015810364',
      loanNumber: 'LN-058',
      principal: 5000,
      pendingCount: 2,
      pendingDueNumbers: [4, 5],
      totalAmount: 2500,
      oldestDueDate: new Date('2026-12-01T00:00:00.000Z'),
    });
    expect(resCooldown).toEqual({
      skipped: true,
      reason: 'Twice-weekly cooldown active (< 3 days since last SMS)',
    });
    expect(smsSpy).not.toHaveBeenCalled();

    // Limit reached (2 SMS in last 7 days even if last was 3 days ago)
    prisma.notification.findMany.mockResolvedValueOnce([
      {
        id: 'log-1',
        message: 'OM Finance: Hi Sakthi, Loan #LN-058 (Principal: ₹5,000.00) - Pending Dues: #4, #5, Total Due: ₹2,500.00',
        sentAt: threeDaysAgo,
      },
      {
        id: 'log-2',
        message: 'OM Finance: Hi Sakthi, Loan #LN-058 (Principal: ₹5,000.00) - Pending Dues: #4, #5, Total Due: ₹2,500.00',
        sentAt: sixDaysAgo,
      },
    ]);
    const resLimit = await notificationService.sendDailyLoanDueNotification({
      customerId: 'cust-1',
      customerName: 'Sakthi',
      customerPhone: '8015810364',
      loanNumber: 'LN-058',
      principal: 5000,
      pendingCount: 2,
      pendingDueNumbers: [4, 5],
      totalAmount: 2500,
      oldestDueDate: new Date('2026-12-01T00:00:00.000Z'),
    });
    expect(resLimit).toEqual({
      skipped: true,
      reason: 'Twice-weekly limit reached (2 SMS in last 7 IST days)',
    });
    expect(smsSpy).not.toHaveBeenCalled();

    // Allowed (only 1 SMS in last 7 days and 3 days ago -> 2nd weekly reminder fires)
    prisma.notification.findMany.mockResolvedValueOnce([
      {
        id: 'log-1',
        message: 'OM Finance: Hi Sakthi, Loan #LN-058 (Principal: ₹5,000.00) - Pending Dues: #4, #5, Total Due: ₹2,500.00',
        sentAt: threeDaysAgo,
      },
    ]);
    smsSpy.mockResolvedValueOnce({ status: 'SENT' });
    prisma.notification.create.mockResolvedValueOnce({ id: 'weekly-2nd' });

    const resAllowed = await notificationService.sendDailyLoanDueNotification({
      customerId: 'cust-1',
      customerName: 'Sakthi',
      customerPhone: '8015810364',
      loanNumber: 'LN-058',
      principal: 5000,
      pendingCount: 2,
      pendingDueNumbers: [4, 5],
      totalAmount: 2500,
      oldestDueDate: new Date('2026-12-01T00:00:00.000Z'),
    });
    expect(resAllowed.smsStatus).toBe('SENT');
    expect(smsSpy).toHaveBeenCalledTimes(1);
    smsSpy.mockRestore();
  });

  test('scheduleDueReminderJob and scheduleOverdueCheckerJob configure Asia/Kolkata timezone', () => {
    prisma.due.updateMany.mockResolvedValue({ count: 0 });
    prisma.due.findMany.mockResolvedValue([]);

    scheduleDueReminderJob();
    scheduleOverdueCheckerJob();

    expect(cron.schedule).toHaveBeenCalledWith(
      '0 9 * * *',
      expect.any(Function),
      { timezone: 'Asia/Kolkata' }
    );
    expect(cron.schedule).toHaveBeenCalledWith(
      '0 0 * * *',
      expect.any(Function),
      { timezone: 'Asia/Kolkata' }
    );
  });

  test('runDueReminders syncs overdue statuses and dispatches daily notification per due-listed loan', async () => {
    const markSpy = jest.spyOn(dueService, 'markOverdueDues').mockResolvedValueOnce({ updatedCount: 1 });
    const getDuesSpy = jest.spyOn(dueService, 'getDuesByCustomer').mockResolvedValueOnce([
      {
        customerId: 'cust-1',
        customerName: 'Divakar',
        customerPhone: '8015810397',
        customerEmail: null,
        loanId: 'loan-1',
        loanNumber: 'LN-099',
        principal: 10000,
        pendingDueNumbers: [3, 4],
        totalAmount: 2000,
        oldestDueDate: new Date('2026-12-01T00:00:00.000Z'),
      },
    ]);
    const sendSpy = jest
      .spyOn(notificationService, 'sendDailyLoanDueNotification')
      .mockResolvedValueOnce({ smsStatus: 'STUBBED', message: 'stub' });

    const summary = await runDueReminders();

    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(getDuesSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(summary).toEqual({ total: 1, sentCount: 1, skippedCount: 0, failedCount: 0 });

    markSpy.mockRestore();
    getDuesSpy.mockRestore();
    sendSpy.mockRestore();
  });

  test('smsService dispatches via TextBee gateway when configured', async () => {
    const env = require('../../src/config/env');
    const prevProvider = env.SMS_PROVIDER;
    const prevKey = env.SMS_API_KEY;
    const prevDevice = env.SMS_DEVICE_ID;
    const prevFetch = global.fetch;

    env.SMS_PROVIDER = 'textbee';
    env.SMS_API_KEY = 'tb-test-key';
    env.SMS_DEVICE_ID = 'device-123';
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, status: 200 });

    const result = await smsService.send('+91 81225 04829', 'OM Finance: Test SMS');

    expect(result).toEqual({ status: 'SENT' });
    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.textbee.dev/api/v1/gateway/send-sms',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': 'tb-test-key',
        },
        body: JSON.stringify({
          recipients: ['+918122504829'],
          message: 'OM Finance: Test SMS',
          deviceId: 'device-123',
        }),
      })
    );

    env.SMS_PROVIDER = prevProvider;
    env.SMS_API_KEY = prevKey;
    env.SMS_DEVICE_ID = prevDevice;
    global.fetch = prevFetch;
  });
});
