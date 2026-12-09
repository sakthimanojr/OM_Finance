const { formatINR } = require('../../../utils/currencyFormatter');
const { formatISTDate } = require('../../../utils/dateHelper');
const { buildLoanContext } = require('./templateHelpers');

function dueReminderTemplate({
  customerName,
  amount,
  dueDate,
  daysUntilDue,
  financeName,
  loanNumber,
  principal,
  dueNumber,
  pendingDueNumbers,
}) {
  const dateStr = dueDate ? formatISTDate(dueDate) : '';
  let timing;
  if (daysUntilDue === 0) timing = `due today, ${dateStr}`;
  else if (daysUntilDue > 0) timing = `due in ${daysUntilDue} day(s) on ${dateStr}`;
  else timing = `overdue since ${dateStr}`;

  const { brand, loanHeader, duesLabel } = buildLoanContext({
    financeName,
    loanNumber,
    principal,
    pendingDueNumbers,
    dueNumber,
  });

  const duePrefix = duesLabel ? `${duesLabel}, ` : '';
  const amountFormatted = formatINR(amount);
  const message = `${brand}: Hi ${customerName}, ${loanHeader} - ${duePrefix}Total Due: ${amountFormatted} (${timing}). Please pay on time to avoid late charges.`;

  const html = [
    `<p><strong>${brand}</strong></p>`,
    `<p>Hi ${customerName},</p>`,
    `<p><strong>${loanHeader}</strong></p>`,
    duesLabel ? `<p>${duesLabel}</p>` : '',
    `<p>Total Due: <strong>${amountFormatted}</strong> (${timing}). Please pay on time to avoid late charges.</p>`,
  ]
    .filter(Boolean)
    .join('');

  return { message, html, subject: `${brand} - Payment Due Reminder` };
}

module.exports = dueReminderTemplate;
