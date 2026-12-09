const env = require('../../../config/env');
const { formatINR } = require('../../../utils/currencyFormatter');

/**
 * Formats pending due numbers (e.g. [4, 5, 6] -> "Pending Dues: #4, #5, #6").
 * Accepts either an array (`pendingDueNumbers`) or a single `dueNumber`.
 */
function formatPendingDuesLabel({ pendingDueNumbers, dueNumber }) {
  const nums = Array.isArray(pendingDueNumbers) && pendingDueNumbers.length > 0
    ? pendingDueNumbers
    : (dueNumber !== undefined && dueNumber !== null ? [dueNumber] : []);
  if (nums.length === 0) return '';
  const uniqueSorted = [...new Set(nums.map((n) => Number(n)).filter((n) => !Number.isNaN(n)))].sort((a, b) => a - b);
  if (uniqueSorted.length === 0) return '';
  const prefix = uniqueSorted.length === 1 ? 'Pending Due' : 'Pending Dues';
  return `${prefix}: ${uniqueSorted.map((n) => `#${n}`).join(', ')}`;
}

/**
 * Builds common loan + finance context strings shared by reminder and overdue templates.
 */
function buildLoanContext({ financeName, loanNumber, principal, pendingDueNumbers, dueNumber }) {
  const brand = (financeName || env.FINANCE_NAME || 'OM Finance').trim();
  const loanLabel = loanNumber ? `Loan #${loanNumber}` : 'Loan';
  const principalPart = principal !== undefined && principal !== null
    ? ` (Principal: ${formatINR(principal)})`
    : '';
  const duesLabel = formatPendingDuesLabel({ pendingDueNumbers, dueNumber });

  return {
    brand,
    loanHeader: `${loanLabel}${principalPart}`,
    duesLabel,
  };
}

module.exports = { formatPendingDuesLabel, buildLoanContext };
