const { formatINR } = require('../../../utils/currencyFormatter');
const { formatISTDate } = require('../../../utils/dateHelper');
const { buildLoanContext } = require('./templateHelpers');

function overdueTemplate({
  customerName,
  amount,
  overdueDays,
  dueDate,
  financeName,
  loanNumber,
  principal,
  dueNumber,
  pendingDueNumbers,
}) {
  const { brand, loanHeader, duesLabel } = buildLoanContext({
    financeName,
    loanNumber,
    principal,
    pendingDueNumbers,
    dueNumber,
  });

  const duePrefix = duesLabel ? `${duesLabel}, ` : '';
  const amountFormatted = formatINR(amount);
  const dateSuffix = dueDate ? ` since ${formatISTDate(dueDate)}` : '';
  const message = `${brand}: Hi ${customerName}, ${loanHeader} - ${duePrefix}Total Due: ${amountFormatted} (overdue by ${overdueDays} day(s)${dateSuffix}). Please pay immediately to avoid late charges.`;

  const html = [
    `<p><strong>${brand}</strong></p>`,
    `<p>Hi ${customerName},</p>`,
    `<p><strong>${loanHeader}</strong></p>`,
    duesLabel ? `<p>${duesLabel}</p>` : '',
    `<p>Total Due: <strong>${amountFormatted}</strong> is <strong>overdue by ${overdueDays} day(s)${dateSuffix}</strong>. Please pay immediately to avoid late charges.</p>`,
  ]
    .filter(Boolean)
    .join('');

  return { message, html, subject: `${brand} - Payment Overdue Notice` };
}

module.exports = overdueTemplate;
