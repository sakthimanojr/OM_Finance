const { round2 } = require('../../../utils/currencyFormatter');
const dateHelper = require('../../../utils/dateHelper');

/**
 * High-value loan: full principal disbursed. Interest accrues monthly on the
 * outstanding principal (e.g. 1%-3%/month) with NO fixed end/deadline.
 * Starts with Due #1 for the current month's interest at startDate; subsequent
 * monthly interest dues are added on-demand via `+` until principal is closed.
 *
 * @param {number} principal
 * @param {number} interestRate - monthly percentage, e.g. 3 for 3%/month
 * @param {Date} startDate
 * @param {number} projectedMonths - initial months to generate (default 1: current month)
 */
function calculate({ principal, interestRate, startDate, projectedMonths = 1 }) {
  const disbursedAmount = round2(principal);
  const monthlyInterest = round2((principal * interestRate) / 100);

  const dueSchedule = [];
  for (let i = 1; i <= projectedMonths; i++) {
    const dueDate = i === 1 ? new Date(startDate) : dateHelper.addMonths(startDate, i - 1);
    dueSchedule.push({ dueNumber: i, dueDate, amount: monthlyInterest, status: 'PENDING' });
  }

  return {
    disbursedAmount,
    installmentAmount: monthlyInterest,
    monthlyInterest,
    outstandingPrincipal: principal,
    dueSchedule,
  };
}

/**
 * Recalculates monthly interest due amount when outstanding principal changes
 * (e.g. after a partial principal repayment).
 */
function recalculateInterest({ outstandingPrincipal, interestRate }) {
  return round2((outstandingPrincipal * interestRate) / 100);
}

module.exports = { calculate, recalculateInterest };
