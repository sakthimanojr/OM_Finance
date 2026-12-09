const prisma = require('../../config/database');
const env = require('../../config/env');
const dateHelper = require('../../utils/dateHelper');
const fcm = require('./channels/fcm.service');
const email = require('./channels/email.service');
const sms = require('./channels/sms.service');
const dueReminderTemplate = require('./templates/dueReminder.template');
const overdueTemplate = require('./templates/overdue.template');
const paymentSuccessTemplate = require('./templates/paymentSuccess.template');
const ApiError = require('../../utils/apiError');

function mapChannelStatus(result) {
  if (result?.status === 'SENT') return 'SENT';
  if (result?.status === 'STUBBED') return 'PENDING';
  return 'FAILED';
}

async function recordNotification({ customerId, channel, type, message, status }) {
  return prisma.notification.create({
    data: { customerId, channel, type, message, status, sentAt: status === 'SENT' ? new Date() : null },
  });
}

function matchesLoanTag(message, loanNumber) {
  if (!loanNumber) return true;
  const escaped = String(loanNumber).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`Loan #${escaped}(?![A-Za-z0-9-])`).test(message || '');
}

function matchesSinglePendingDueTag(message, dueNumber) {
  if (dueNumber === undefined || dueNumber === null) return false;
  return new RegExp(`Pending Due: #${Number(dueNumber)}(?!\\d)`).test(message || '');
}

/**
 * Enforces reminder frequency rules per loan in IST:
 * - Never sends more than once on the same IST day.
 * - If 1 due is pending: sends only 1 time for that due until the next due arrives.
 * - If 2 or more dues are pending: sends at most twice per rolling 7 IST days (>= 3 days apart).
 */
async function checkDailyDueSmsEligibility({ customerId, loanNumber, pendingDueNumbers, pendingCount }) {
  const now = new Date();
  const startOfToday = dateHelper.startOfISTDay(now);
  const endOfToday = dateHelper.endOfISTDay(now);
  const sevenDaysAgoStart = dateHelper.addDays(startOfToday, -6);

  const recentLogs = await prisma.notification.findMany({
    where: {
      customerId,
      channel: 'SMS',
      type: { in: ['DAILY_DUE_SMS', 'DUE_REMINDER', 'OVERDUE'] },
      status: 'SENT',
    },
    orderBy: { sentAt: 'desc' },
    take: 50,
    select: { id: true, message: true, sentAt: true },
  });

  const loanLogs = recentLogs.filter((n) => matchesLoanTag(n.message, loanNumber));
  if (loanLogs.length === 0) return { allowed: true };

  const sentToday = loanLogs.some((n) => n.sentAt && n.sentAt >= startOfToday && n.sentAt <= endOfToday);
  if (sentToday) {
    return { allowed: false, reason: 'Already sent today (IST)' };
  }

  const effectiveCount = Array.isArray(pendingDueNumbers) && pendingDueNumbers.length > 0
    ? pendingDueNumbers.length
    : (pendingCount || 1);

  if (effectiveCount === 1) {
    const singleDueNum = Array.isArray(pendingDueNumbers) ? pendingDueNumbers[0] : undefined;
    const alreadyRemindedSingle = loanLogs.some((n) => matchesSinglePendingDueTag(n.message, singleDueNum));
    if (alreadyRemindedSingle) {
      return { allowed: false, reason: 'Single pending due already reminded once' };
    }
    return { allowed: true };
  }

  // 2 or more pending dues -> twice a week (at least 3 IST days apart, max 2 in 7 IST days)
  const latestSent = loanLogs.find((n) => n.sentAt);
  if (latestSent?.sentAt) {
    const daysSinceLast = dateHelper.istDaysBetween(latestSent.sentAt, now);
    if (daysSinceLast < 3) {
      return { allowed: false, reason: 'Twice-weekly cooldown active (< 3 days since last SMS)' };
    }
  }

  const sentInLast7Days = loanLogs.filter(
    (n) => n.sentAt && n.sentAt >= sevenDaysAgoStart && n.sentAt <= endOfToday
  ).length;
  if (sentInLast7Days >= 2) {
    return { allowed: false, reason: 'Twice-weekly limit reached (2 SMS in last 7 IST days)' };
  }

  return { allowed: true };
}

async function sendDueReminder(customer, due) {
  const remainingAmount = Math.max(0, Number(due.amount) - Number(due.paidAmount || 0));
  if (remainingAmount <= 0) return { skipped: true, reason: 'No remaining balance' };

  const daysUntilDue = dateHelper.istDaysBetween(new Date(), due.dueDate);
  const { message, html, subject } = dueReminderTemplate({
    customerName: customer.name,
    amount: remainingAmount,
    dueDate: due.dueDate,
    daysUntilDue,
    financeName: env.FINANCE_NAME,
    loanNumber: due.loan?.loanNumber,
    principal: due.loan?.principal !== undefined ? Number(due.loan.principal) : undefined,
    dueNumber: due.dueNumber,
    pendingDueNumbers: due.pendingDueNumbers,
  });

  if (customer.email) {
    const result = await email.send(customer.email, subject, html);
    await recordNotification({
      customerId: customer.id,
      channel: 'EMAIL',
      type: 'DUE_REMINDER',
      message,
      status: mapChannelStatus(result),
    });
  }

  const smsResult = await sms.send(customer.phone, message);
  await recordNotification({
    customerId: customer.id,
    channel: 'SMS',
    type: 'DUE_REMINDER',
    message,
    status: mapChannelStatus(smsResult),
  });

  return { smsStatus: smsResult.status, message };
}

async function sendOverdueNotice(customer, due, overdueDays) {
  const remainingAmount = Math.max(0, Number(due.amount) - Number(due.paidAmount || 0));
  if (remainingAmount <= 0) return { skipped: true, reason: 'No remaining balance' };

  const { message, html, subject } = overdueTemplate({
    customerName: customer.name,
    amount: remainingAmount,
    overdueDays,
    dueDate: due.dueDate,
    financeName: env.FINANCE_NAME,
    loanNumber: due.loan?.loanNumber,
    principal: due.loan?.principal !== undefined ? Number(due.loan.principal) : undefined,
    dueNumber: due.dueNumber,
    pendingDueNumbers: due.pendingDueNumbers,
  });

  if (customer.email) {
    const result = await email.send(customer.email, subject, html);
    await recordNotification({
      customerId: customer.id,
      channel: 'EMAIL',
      type: 'OVERDUE',
      message,
      status: mapChannelStatus(result),
    });
  }

  const smsResult = await sms.send(customer.phone, message);
  await recordNotification({
    customerId: customer.id,
    channel: 'SMS',
    type: 'OVERDUE',
    message,
    status: mapChannelStatus(smsResult),
  });

  return { smsStatus: smsResult.status, message };
}

/**
 * Sends one consolidated daily SMS (and Email if available) per loan covering all
 * due-today and overdue pending dues, applying IST frequency throttling:
 * - 1 pending due: 1 time until next due
 * - 2+ pending dues: twice a week
 */
async function sendDailyLoanDueNotification(loanDueGroup) {
  const {
    customerId,
    customerName,
    customerPhone,
    customerEmail,
    loanNumber,
    principal,
    pendingCount,
    pendingDueNumbers,
    totalAmount,
    oldestDueDate,
  } = loanDueGroup;

  if (!customerPhone || Number(totalAmount) <= 0) {
    return { skipped: true, reason: 'No phone or balance' };
  }

  const eligibility = await checkDailyDueSmsEligibility({
    customerId,
    loanNumber,
    pendingDueNumbers,
    pendingCount,
  });
  if (!eligibility.allowed) {
    return { skipped: true, reason: eligibility.reason };
  }

  const overdueDays = oldestDueDate ? Math.max(0, dateHelper.istDaysBetween(oldestDueDate, new Date())) : 0;
  const templatePayload = {
    customerName,
    amount: Number(totalAmount),
    dueDate: oldestDueDate || new Date(),
    overdueDays,
    daysUntilDue: overdueDays > 0 ? -overdueDays : 0,
    financeName: env.FINANCE_NAME,
    loanNumber,
    principal,
    pendingDueNumbers,
  };

  const { message, html, subject } = overdueDays > 0
    ? overdueTemplate(templatePayload)
    : dueReminderTemplate(templatePayload);

  if (customerEmail) {
    const emailResult = await email.send(customerEmail, subject, html);
    await recordNotification({
      customerId,
      channel: 'EMAIL',
      type: 'DAILY_DUE_SMS',
      message,
      status: mapChannelStatus(emailResult),
    });
  }

  const smsResult = await sms.send(customerPhone, message);
  await recordNotification({
    customerId,
    channel: 'SMS',
    type: 'DAILY_DUE_SMS',
    message,
    status: mapChannelStatus(smsResult),
  });

  return { smsStatus: smsResult.status, message };
}

async function sendPaymentSuccess(customer, payment, receiptNumber) {
  const { message, html, subject } = paymentSuccessTemplate({
    customerName: customer.name,
    amount: payment.amount,
    receiptNumber,
  });
  if (customer.email) {
    await email.send(customer.email, subject, html);
  }
  const smsResult = await sms.send(customer.phone, message);
  await recordNotification({
    customerId: customer.id,
    channel: 'SMS',
    type: 'PAYMENT_SUCCESS',
    message,
    status: mapChannelStatus(smsResult),
  });
}

async function sendManual(customerId, message, channel = 'PUSH') {
  const customer = await prisma.customer.findUnique({ where: { id: customerId } });
  if (!customer) throw ApiError.notFound('Customer not found');

  let result = { status: 'STUBBED' };
  if (channel === 'EMAIL' && customer.email) {
    result = await email.send(customer.email, 'Notification', `<p>${message}</p>`);
  } else if (channel === 'SMS') {
    result = await sms.send(customer.phone, message);
  } else if (channel === 'PUSH') {
    result = await fcm.send(null, 'Notification', message);
  }

  return recordNotification({
    customerId,
    channel,
    type: 'MANUAL',
    message,
    status: mapChannelStatus(result),
  });
}

async function listForCustomer(customerId) {
  return prisma.notification.findMany({
    where: { customerId },
    orderBy: { createdAt: 'desc' },
  });
}

module.exports = {
  sendDueReminder,
  sendOverdueNotice,
  sendDailyLoanDueNotification,
  sendPaymentSuccess,
  sendManual,
  listForCustomer,
};
