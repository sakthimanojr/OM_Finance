const bcrypt = require('bcryptjs');
const prisma = require('../../config/database');
const ApiError = require('../../utils/apiError');
const customerService = require('../customer/customer.service');
const weeklyCalc = require('./calculators/weeklyLoan.calculator');
const monthlyCalc = require('./calculators/monthlyEmiLoan.calculator');
const highValueCalc = require('./calculators/highValueLoan.calculator');
const { round2 } = require('../../utils/currencyFormatter');
const dateHelper = require('../../utils/dateHelper');
const { decrypt } = require('../../utils/encryption');

function safeDecrypt(val) {
  if (!val) return null;
  try {
    return decrypt(val);
  } catch (_) {
    return null;
  }
}

function normalizeLoanNumber(val) {
  return String(val || '').replace(/[\s-]+/g, '').toLowerCase();
}

function syncLoanDuesAndStatus(loan, startOfDay = dateHelper.startOfISTDay()) {
  if (!loan || ['CLOSED', 'COMPLETED'].includes(loan.status) || !Array.isArray(loan.dues)) {
    return loan;
  }

  const isHighValue = loan.type === 'HIGH_VALUE';
  if (!isHighValue) {
    const toMissedIds = [];
    const toPendingIds = [];

    for (const d of loan.dues) {
      const dueDate = new Date(d.dueDate);
      if (d.status === 'PENDING' && dueDate < startOfDay) {
        d.status = 'MISSED';
        if (d.id) toMissedIds.push(d.id);
      } else if (d.status === 'MISSED' && Number(d.paidAmount || 0) <= 0 && dueDate >= startOfDay) {
        d.status = 'PENDING';
        if (d.id) toPendingIds.push(d.id);
      }
    }

    if (toMissedIds.length > 0 && typeof prisma.due?.updateMany === 'function') {
      Promise.resolve(
        prisma.due.updateMany({ where: { id: { in: toMissedIds } }, data: { status: 'MISSED' } })
      ).catch(() => {});
    }
    if (toPendingIds.length > 0 && typeof prisma.due?.updateMany === 'function') {
      Promise.resolve(
        prisma.due.updateMany({ where: { id: { in: toPendingIds } }, data: { status: 'PENDING' } })
      ).catch(() => {});
    }
  }

  const hasOverdueDues = isHighValue
    ? loan.dues.some((d) => d.status === 'MISSED')
    : loan.dues.some(
        (d) => d.status === 'MISSED' || (d.status === 'PENDING' && new Date(d.dueDate) < startOfDay)
      );
  const allPaid = !isHighValue && loan.dues.length > 0 && loan.dues.every((d) => d.status === 'PAID');

  let correctStatus = loan.status;
  if (allPaid) {
    correctStatus = 'COMPLETED';
  } else if (hasOverdueDues) {
    correctStatus = 'OVERDUE';
  } else {
    correctStatus = 'ACTIVE';
  }

  if (correctStatus !== loan.status) {
    loan.status = correctStatus;
    if (typeof prisma.loan?.update === 'function') {
      Promise.resolve(
        prisma.loan.update({ where: { id: loan.id }, data: { status: correctStatus } })
      ).catch(() => {});
    }
  }

  return loan;
}

function applyLoanBorrower(loan) {
  if (!loan) return loan;
  if (loan.customer) {
    const { aadhaarEncrypted, panEncrypted, ...customerRest } = loan.customer;
    const decryptedPan = panEncrypted ? safeDecrypt(panEncrypted) : customerRest.pan || null;
    const decryptedAadhaar = aadhaarEncrypted ? safeDecrypt(aadhaarEncrypted) : customerRest.aadhaar || null;
    loan.customer = {
      ...customerRest,
      ...(decryptedPan !== null ? { pan: decryptedPan } : {}),
      ...(decryptedAadhaar !== null ? { aadhaar: decryptedAadhaar } : {}),
    };
    if (loan.borrowerName) loan.customer.name = loan.borrowerName;
    if (loan.borrowerPhone) loan.customer.phone = loan.borrowerPhone;
  }
  return loan;
}

async function createLoan(payload) {
  // 0. Loan number is strictly required — never allow creating loans without loan number
  if (!payload.loanNumber || !String(payload.loanNumber).trim()) {
    throw ApiError.badRequest('Loan number is required to create a loan');
  }
  payload.loanNumber = String(payload.loanNumber).trim();
  const normalizedNew = normalizeLoanNumber(payload.loanNumber);
  const allExistingNumbers = await prisma.loan.findMany({ select: { id: true, loanNumber: true } });
  const existingLoan = allExistingNumbers.find(
    (l) => l.loanNumber && normalizeLoanNumber(l.loanNumber) === normalizedNew
  );
  if (existingLoan) {
    throw ApiError.conflict(`A loan with loan number "${existingLoan.loanNumber}" already exists`);
  }

  // Clean up any orphaned closed_loans snapshots for this loanNumber whose Loan no longer exists
  const orphanClosed = await prisma.closedLoan.findMany({
    where: { loanNumber: { equals: payload.loanNumber, mode: 'insensitive' } },
    select: { id: true, loanId: true },
  });
  for (const oc of orphanClosed) {
    const linkedLoan = await prisma.loan.findUnique({ where: { id: oc.loanId }, select: { id: true } });
    if (!linkedLoan) {
      await prisma.closedLoan.delete({ where: { id: oc.id } }).catch(() => {});
    }
  }

  let customer;

  // 1. Look up by customerId if provided (uuid, phone, or name)
  if (payload.customerId && String(payload.customerId).trim().length > 0) {
    const rawId = String(payload.customerId).trim();
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawId);
    if (isUuid) {
      customer = await prisma.customer.findUnique({ where: { id: rawId } });
    }
    if (!customer) {
      customer = await prisma.customer.findFirst({
        where: {
          OR: [
            { phone: rawId },
            { name: { equals: rawId, mode: 'insensitive' } },
          ],
        },
      });
    }
  }

  // 2. If customer object provided (new customer or recognized by phone for 2nd loan)
  if (!customer && payload.customer) {
    const phone = payload.customer.phone ? String(payload.customer.phone).trim() : null;
    if (phone) {
      customer = await prisma.customer.findFirst({ where: { phone } });
    }

    if (!customer) {
      // Auto-create new customer profile
      customer = await customerService.createCustomer(payload.customer);
    }
  }

  if (!customer) throw ApiError.notFound('Customer details required or customer not found');

  // Each loan is independent — ensure customer and user are ACTIVE, but NEVER
  // overwrite an existing customer's name/details if they already have other loans.
  const existingLoansCount = await prisma.loan.count({ where: { customerId: customer.id } });
  const customerUpdate = { status: 'ACTIVE' };
  if (existingLoansCount === 0) {
    if (payload.customer?.name) customerUpdate.name = String(payload.customer.name).trim();
    if (payload.customer?.fatherName !== undefined) customerUpdate.fatherName = payload.customer.fatherName;
    if (payload.customer?.address !== undefined) customerUpdate.address = payload.customer.address;
    if (payload.customer?.guarantorName !== undefined) customerUpdate.guarantorName = payload.customer.guarantorName;
    if (payload.customer?.guarantorPhone !== undefined) customerUpdate.guarantorPhone = payload.customer.guarantorPhone;
  }

  customer = await prisma.customer.update({
    where: { id: customer.id },
    data: customerUpdate,
  });

  if (customer.userId) {
    const userUpdate = { isActive: true };
    if (existingLoansCount === 0 && payload.customer?.password && String(payload.customer.password).trim().length > 0) {
      userUpdate.passwordHash = await bcrypt.hash(String(payload.customer.password).trim(), 10);
    }
    await prisma.user.update({
      where: { id: customer.userId },
      data: userUpdate,
    }).catch(() => {});
  }

  const loanBorrowerName = payload.customer?.name ? String(payload.customer.name).trim() : customer.name;
  const loanBorrowerPhone = payload.customer?.phone ? String(payload.customer.phone).trim() : customer.phone;

  payload.customerId = customer.id;

  // Loan number is already validated and trimmed above

  const startDate = new Date(payload.startDate);
  let calcResult;

  if (payload.type === 'WEEKLY') {
    calcResult = weeklyCalc.calculate({
      principal: payload.principal,
      interestRate: payload.interestRate,
      agreementFee: payload.agreementFee || 0,
      termCount: payload.termCount,
      startDate,
    });
  } else if (payload.type === 'MONTHLY') {
    calcResult = monthlyCalc.calculate({
      principal: payload.principal,
      interestRate: payload.interestRate !== undefined ? payload.interestRate : 15,
      agreementFee: payload.agreementFee !== undefined ? payload.agreementFee : 100,
      termCount: payload.termCount || 5,
      startDate,
    });
  } else if (payload.type === 'HIGH_VALUE') {
    calcResult = highValueCalc.calculate({
      principal: payload.principal,
      interestRate: payload.interestRate,
      startDate,
    });
  } else {
    throw ApiError.badRequest('Unsupported loan type');
  }

  const loan = await prisma.$transaction(async (tx) => {
    const created = await tx.loan.create({
      data: {
        customerId: payload.customerId,
        loanNumber: payload.loanNumber || null,
        borrowerName: loanBorrowerName,
        borrowerPhone: loanBorrowerPhone,
        type: payload.type,
        principal: payload.principal,
        interestRate: payload.interestRate,
        agreementFee: payload.agreementFee || 0,
        disbursedAmount: calcResult.disbursedAmount,
        startDate,
        endDate: calcResult.endDate || null,
        termCount: payload.termCount || null,
        installmentAmount: calcResult.installmentAmount,
        disbursementMethod: (payload.disbursementMethod && String(payload.disbursementMethod).toUpperCase().includes('BANK')) ? 'BANK' : 'CASH',
        status: 'ACTIVE',
      },
    });

    await tx.due.createMany({
      data: calcResult.dueSchedule.map((d) => ({
        loanId: created.id,
        dueNumber: d.dueNumber,
        dueDate: d.dueDate,
        amount: d.amount,
        status: 'PENDING',
      })),
    });

    return created;
  });

  return getLoanById(loan.id);
}

async function getLoanById(id) {
  const loan = await prisma.loan.findUnique({
    where: { id },
    include: {
      customer: {
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          fatherName: true,
          address: true,
          aadhaarLast4: true,
          aadhaarEncrypted: true,
          panEncrypted: true,
          occupation: true,
          monthlyIncome: true,
          guarantorName: true,
          guarantorPhone: true,
          emergencyContact: true,
        },
      },
      dues: {
        orderBy: { dueNumber: 'asc' },
        include: {
          payments: {
            where: { status: 'SUCCESS' },
            orderBy: { paidAt: 'desc' },
            include: { receipt: true },
          },
        },
      },
    },
  });
  if (!loan) throw ApiError.notFound('Loan not found');

  // Verify and self-heal overdue dues and loan status dynamically
  syncLoanDuesAndStatus(loan);

  return applyLoanBorrower(loan);
}

async function listLoans({ customerId, status, type, page, limit }) {
  page = parseInt(page, 10) || 1;
  limit = parseInt(limit, 10) || 500;
  const where = {};
  if (customerId) where.customerId = customerId;
  if (status) {
    const s = status.toUpperCase();
    if (s === 'ACTIVE') {
      where.status = { in: ['ACTIVE', 'OVERDUE'] };
    } else if (s === 'CLOSED') {
      where.status = { in: ['CLOSED', 'COMPLETED'] };
    } else if (s === 'ALL') {
      // All loans - no status restriction
    } else {
      where.status = status;
    }
  }
  if (type) where.type = type;

  const [items, total] = await Promise.all([
    prisma.loan.findMany({
      where,
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        dues: { orderBy: { dueNumber: 'asc' } },
      },
      orderBy: { loanNumber: 'asc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.loan.count({ where }),
  ]);

  const startOfDay = dateHelper.startOfISTDay();

  for (const loan of items) {
    syncLoanDuesAndStatus(loan, startOfDay);
    applyLoanBorrower(loan);
  }

  return { items, total, page, limit, totalPages: Math.ceil(total / limit) };
}

async function closeLoan(id, remarks) {
  const loan = await getLoanById(id);
  const pendingDues = loan.dues.filter((d) => d.status === 'PENDING');
  if (pendingDues.length > 0) {
    throw ApiError.badRequest('Cannot close loan with pending dues. Settle all dues first.');
  }
  return prisma.loan.update({
    where: { id },
    data: { status: 'CLOSED', updatedAt: new Date() },
  });
}

function allocateSettlementParts(amountToSettle, paymentMethod, splitState) {
  const amt = round2(amountToSettle);
  if (amt <= 0) return [];

  if (paymentMethod !== 'SPLIT') {
    return [{ method: paymentMethod, amount: amt }];
  }

  const parts = [];
  let rem = amt;

  if (splitState.cashPool > 0) {
    const takeCash = round2(Math.min(rem, splitState.cashPool));
    if (takeCash > 0) {
      parts.push({ method: 'CASH', amount: takeCash });
      splitState.cashPool = round2(splitState.cashPool - takeCash);
      rem = round2(rem - takeCash);
    }
  }

  if (rem > 0 && splitState.accountPool > 0) {
    const takeAccount = round2(Math.min(rem, splitState.accountPool));
    if (takeAccount > 0) {
      parts.push({ method: 'BANK_TRANSFER', amount: takeAccount });
      splitState.accountPool = round2(splitState.accountPool - takeAccount);
      rem = round2(rem - takeAccount);
    }
  }

  if (rem > 0) {
    const totalOrig = splitState.origCash + splitState.origAccount;
    const cashPart = totalOrig > 0 ? round2((rem * splitState.origCash) / totalOrig) : 0;
    const accPart = round2(rem - cashPart);
    if (cashPart > 0) parts.push({ method: 'CASH', amount: cashPart });
    if (accPart > 0) parts.push({ method: 'BANK_TRANSFER', amount: accPart });
  }

  return parts;
}

/**
 * Settles all outstanding dues of specified loans via CASH, BANK_TRANSFER, or SPLIT
 * (Cash + Account) on the given date (default: today), creates Payment records,
 * and marks the loans as CLOSED.
 */
async function settleAndCloseLoans({
  loanIds,
  paymentMethod = 'BANK_TRANSFER',
  cashAmount = 0,
  accountAmount = 0,
  paidAt = null,
  remarks = '',
}) {
  if (!Array.isArray(loanIds) || loanIds.length === 0) {
    throw ApiError.badRequest('At least one loanId is required');
  }

  if (paymentMethod === 'SPLIT') {
    const cash = round2(Math.max(0, Number(cashAmount) || 0));
    const acc = round2(Math.max(0, Number(accountAmount) || 0));
    if (cash + acc <= 0) {
      throw ApiError.badRequest('Total payment amount (cash + account) must be greater than zero');
    }
  }

  const effectivePaidAt = paidAt && !isNaN(new Date(paidAt).getTime())
    ? new Date(paidAt)
    : new Date();

  const splitState = {
    origCash: round2(Math.max(0, Number(cashAmount) || 0)),
    origAccount: round2(Math.max(0, Number(accountAmount) || 0)),
    cashPool: round2(Math.max(0, Number(cashAmount) || 0)),
    accountPool: round2(Math.max(0, Number(accountAmount) || 0)),
  };

  const results = [];
  let totalAmountSettled = 0;
  let totalCashSettled = 0;
  let totalAccountSettled = 0;
  let totalDuesSettled = 0;

  for (const id of loanIds) {
    const loan = await prisma.loan.findUnique({
      where: { id },
      include: {
        customer: true,
        dues: { orderBy: { dueNumber: 'asc' } },
      },
    });
    if (!loan) continue;

    let loanSettledAmount = 0;
    let loanCashSettled = 0;
    let loanAccountSettled = 0;
    const unpaidDues = loan.dues.filter((d) => d.status !== 'PAID');

    await prisma.$transaction(async (tx) => {
      // 1. Settle all unpaid dues
      for (const due of unpaidDues) {
        const totalDueAmt = Number(due.amount);
        const alreadyPaid = Number(due.paidAmount || 0);
        const remainingToPay = Math.max(0, round2(totalDueAmt - alreadyPaid));
        let duePrimaryMethod = paymentMethod === 'SPLIT'
          ? (splitState.origCash >= splitState.origAccount ? 'CASH' : 'BANK_TRANSFER')
          : paymentMethod;

        if (remainingToPay > 0) {
          const parts = allocateSettlementParts(remainingToPay, paymentMethod, splitState);
          let partCash = 0;
          let partAcc = 0;
          for (const part of parts) {
            await tx.payment.create({
              data: {
                dueId: due.id,
                loanId: loan.id,
                customerId: loan.customerId,
                amount: part.amount,
                method: part.method,
                status: 'SUCCESS',
                paidAt: effectivePaidAt,
              },
            });
            if (part.method === 'CASH') {
              loanCashSettled = round2(loanCashSettled + part.amount);
              partCash = round2(partCash + part.amount);
            } else {
              loanAccountSettled = round2(loanAccountSettled + part.amount);
              partAcc = round2(partAcc + part.amount);
            }
          }
          if (paymentMethod === 'SPLIT') {
            duePrimaryMethod = partCash >= partAcc ? 'CASH' : 'BANK_TRANSFER';
          }
          loanSettledAmount = round2(loanSettledAmount + remainingToPay);
          totalDuesSettled += 1;
        }

        const dueUpdateData = {
          status: 'PAID',
          paidDate: effectivePaidAt,
          paidAmount: totalDueAmt,
          paymentMethod: duePrimaryMethod,
        };
        if (remarks) {
          dueUpdateData.remarks = remarks;
        }

        await tx.due.update({
          where: { id: due.id },
          data: dueUpdateData,
        });
      }

      // 2. High-value loans principal check
      if (loan.type === 'HIGH_VALUE') {
        const principal = Number(loan.principal);
        const totalColl = Number(loan.totalCollection || 0);
        const remainingPrincipal = Math.max(0, round2(principal - totalColl));
        if (remainingPrincipal > 0) {
          const parts = allocateSettlementParts(remainingPrincipal, paymentMethod, splitState);
          for (const part of parts) {
            await tx.payment.create({
              data: {
                dueId: unpaidDues[0]?.id || null,
                loanId: loan.id,
                customerId: loan.customerId,
                amount: part.amount,
                method: part.method,
                status: 'SUCCESS',
                paidAt: effectivePaidAt,
              },
            });
            if (part.method === 'CASH') loanCashSettled = round2(loanCashSettled + part.amount);
            else loanAccountSettled = round2(loanAccountSettled + part.amount);
          }
          loanSettledAmount = round2(loanSettledAmount + remainingPrincipal);
        }
      }

      // 3. Mark loan as CLOSED and update totalCollection
      const updatedTotalCollection = round2(Number(loan.totalCollection || 0) + loanSettledAmount);
      await tx.loan.update({
        where: { id: loan.id },
        data: {
          status: 'CLOSED',
          totalCollection: updatedTotalCollection,
          updatedAt: effectivePaidAt,
        },
      });
    });

    totalAmountSettled = round2(totalAmountSettled + loanSettledAmount);
    totalCashSettled = round2(totalCashSettled + loanCashSettled);
    totalAccountSettled = round2(totalAccountSettled + loanAccountSettled);
    results.push({
      loanId: loan.id,
      loanNumber: loan.loanNumber,
      customerName: loan.customer?.name,
      settledAmount: loanSettledAmount,
      cashSettled: loanCashSettled,
      accountSettled: loanAccountSettled,
      status: 'CLOSED',
    });
  }

  return {
    closedCount: results.length,
    totalAmountSettled,
    totalCashSettled,
    totalAccountSettled,
    totalDuesSettled,
    paymentMethod,
    paidAt: effectivePaidAt,
    loans: results,
  };
}

/**
 * Handles a partial/full principal repayment on a HIGH_VALUE loan.
 * Recalculates future interest-only dues based on new outstanding principal.
 */
async function repayPrincipal(id, amount, paymentMethod) {
  const loan = await getLoanById(id);
  if (loan.type !== 'HIGH_VALUE') {
    throw ApiError.badRequest('Principal repayment is only applicable to high-value loans');
  }

  const interestPaidSoFar = loan.dues.reduce((s, d) => s + Number(d.paidAmount || 0), 0);
  const paidPrincipalSoFar = Math.max(0, round2(Number(loan.totalCollection || 0) - interestPaidSoFar));
  const outstanding = round2(Number(loan.principal) - paidPrincipalSoFar);
  if (amount > outstanding) {
    throw ApiError.badRequest(`Amount exceeds outstanding principal of ${outstanding}`);
  }

  const newOutstanding = round2(outstanding - amount);
  const newTotalCollection = round2(Number(loan.totalCollection || 0) + amount);

  return prisma.$transaction(async (tx) => {
    const newMonthlyInterest = newOutstanding > 0
      ? highValueCalc.recalculateInterest({
          outstandingPrincipal: newOutstanding,
          interestRate: Number(loan.interestRate),
        })
      : 0;

    const updated = await tx.loan.update({
      where: { id },
      data: {
        totalCollection: newTotalCollection,
        installmentAmount: newOutstanding > 0 ? newMonthlyInterest : loan.installmentAmount,
        status: newOutstanding <= 0 ? 'COMPLETED' : loan.status,
      },
    });

    if (newOutstanding > 0) {
      // Update all unpaid dues to reflect new interest amount
      await tx.due.updateMany({
        where: { loanId: id, status: { in: ['PENDING', 'MISSED'] } },
        data: { amount: newMonthlyInterest },
      });
    } else {
      // Fully repaid — cancel remaining pending interest dues
      await tx.due.updateMany({
        where: { loanId: id, status: { in: ['PENDING', 'MISSED'] } },
        data: { status: 'PAID', paidDate: new Date(), paidAmount: 0, remarks: 'Waived — loan closed early' },
      });
    }

    return updated;
  });
}

/**
 * Adds the next monthly interest due for an open-ended HIGH_VALUE loan
 * (no 12-month end limit / no deadline).
 */
async function addNextHighValueDue(id) {
  const loan = await getLoanById(id);
  if (loan.type !== 'HIGH_VALUE') {
    throw ApiError.badRequest('Next due creation is only applicable to high-value loans');
  }
  if (['CLOSED', 'COMPLETED'].includes(loan.status)) {
    throw ApiError.badRequest('Cannot add due to a closed or completed loan');
  }

  const sortedDues = [...loan.dues].sort((a, b) => a.dueNumber - b.dueNumber);
  const lastDue = sortedDues[sortedDues.length - 1];
  const nextDueNumber = lastDue ? lastDue.dueNumber + 1 : 1;
  const nextDueDate = lastDue
    ? dateHelper.addMonths(new Date(lastDue.dueDate), 1)
    : new Date(loan.startDate);

  const interestPaidSoFar = loan.dues.reduce((s, d) => s + Number(d.paidAmount || 0), 0);
  const paidPrincipalSoFar = Math.max(0, round2(Number(loan.totalCollection || 0) - interestPaidSoFar));
  const outstandingPrincipal = Math.max(0, round2(Number(loan.principal) - paidPrincipalSoFar));
  const monthlyInterest = highValueCalc.recalculateInterest({
    outstandingPrincipal,
    interestRate: Number(loan.interestRate),
  });

  return prisma.due.create({
    data: {
      loanId: loan.id,
      dueNumber: nextDueNumber,
      dueDate: nextDueDate,
      amount: monthlyInterest,
      status: 'PENDING',
    },
  });
}

async function updateLoan(id, payload) {
  let loan = await prisma.loan.findUnique({
    where: { id },
    include: { customer: true, dues: { orderBy: { dueNumber: 'asc' } } },
  });
  if (!loan) {
    loan = await prisma.loan.findFirst({
      where: { loanNumber: { equals: id, mode: 'insensitive' } },
      include: { customer: true, dues: { orderBy: { dueNumber: 'asc' } } },
    });
  }
  if (!loan) throw ApiError.notFound('Loan not found');
  const realId = loan.id;
  const oldLoanNumber = loan.loanNumber;

  const newPrincipal = payload.principal !== undefined ? Number(payload.principal) : Number(loan.principal);
  const newInterestRate = payload.interestRate !== undefined ? Number(payload.interestRate) : Number(loan.interestRate);
  const newAgreementFee = payload.agreementFee !== undefined ? Number(payload.agreementFee) : (Number(loan.agreementFee) || 0);
  const newTermCount = payload.termCount !== undefined ? Number(payload.termCount) : loan.termCount;
  const newStartDate = payload.startDate ? new Date(payload.startDate) : new Date(loan.startDate);

  // ── Pure metadata updates (no recalculation needed) ──────────────────────
  const metaUpdate = {};
  if (payload.loanNumber !== undefined && String(payload.loanNumber).trim()) {
    const newNumber = String(payload.loanNumber).trim();
    const normalizedNew = normalizeLoanNumber(newNumber);
    const allLoans = await prisma.loan.findMany({ select: { id: true, loanNumber: true } });
    const existing = allLoans.find(
      (l) => l.id !== realId && l.loanNumber && normalizeLoanNumber(l.loanNumber) === normalizedNew
    );
    if (existing) throw ApiError.conflict(`A loan with loan number "${existing.loanNumber}" already exists`);
    metaUpdate.loanNumber = newNumber;
  }
  if (payload.type !== undefined) metaUpdate.type = payload.type;
  if (payload.disbursementMethod !== undefined) metaUpdate.disbursementMethod = payload.disbursementMethod;
  if (payload.status !== undefined) metaUpdate.status = payload.status;

  // ── Per-loan borrower name / phone update (isolated to THIS loan only) ───
  if (payload.customerName || payload.customerPhone) {
    if (payload.customerName) metaUpdate.borrowerName = String(payload.customerName).trim();
    if (payload.customerPhone) metaUpdate.borrowerPhone = String(payload.customerPhone).trim();

    // Only sync the shared Customer/User row if this customer has no other loans
    const loansForCustomer = await prisma.loan.count({ where: { customerId: loan.customerId } });
    if (loansForCustomer <= 1) {
      const customerData = {};
      if (metaUpdate.borrowerName) customerData.name = metaUpdate.borrowerName;
      if (metaUpdate.borrowerPhone) customerData.phone = metaUpdate.borrowerPhone;
      await prisma.customer.update({ where: { id: loan.customerId }, data: customerData }).catch(() => {});

      if (customerData.phone && loan.customer?.userId) {
        const phoneConflict = await prisma.user.findFirst({
          where: { phone: customerData.phone, id: { not: loan.customer.userId } },
        });
        if (!phoneConflict) {
          await prisma.user.update({
            where: { id: loan.customer.userId },
            data: { phone: customerData.phone },
          }).catch(() => {});
        }
      }
    }
  }

  // Helper to sync ClosedLoan snapshot whenever metadata or schedule changes
  const syncClosedLoanSnapshot = async () => {
    const fresh = await prisma.loan.findUnique({
      where: { id: realId },
      include: {
        customer: { select: { name: true, phone: true } },
        dues: { orderBy: { dueNumber: 'asc' } },
      },
    });
    if (!fresh) return;

    const closedSync = {
      loanNumber: fresh.loanNumber,
      loanType: fresh.type,
      customerName: fresh.borrowerName || fresh.customer?.name,
      customerPhone: fresh.borrowerPhone || fresh.customer?.phone,
      startDate: fresh.startDate,
      endDate: fresh.endDate,
      dueSchedule: fresh.dues.map((d) => ({
        dueNumber: d.dueNumber,
        dueDate: d.dueDate,
        amount: d.amount,
        status: d.status,
        paidDate: d.paidDate,
        paidAmount: d.paidAmount,
        paymentMethod: d.paymentMethod,
      })),
    };

    const matchWhere = [{ loanId: realId }];
    if (oldLoanNumber) {
      matchWhere.push({ loanNumber: { equals: oldLoanNumber, mode: 'insensitive' } });
    }
    await prisma.closedLoan.updateMany({
      where: { OR: matchWhere },
      data: closedSync,
    }).catch(() => {});
  };

  const calcDueDate = (typeStr, start, dueNum) => {
    if (typeStr === 'HIGH_VALUE') {
      return dueNum <= 1 ? new Date(start) : dateHelper.addMonths(start, dueNum - 1);
    }
    if (typeStr === 'MONTHLY') {
      return dateHelper.addMonths(start, dueNum);
    }
    return dateHelper.addWeeks(start, dueNum);
  };

  // ── Allow editing metadata / startDate on CLOSED / COMPLETED loans ───────
  if (['COMPLETED', 'CLOSED'].includes(loan.status) && payload.status !== 'ACTIVE') {
    await prisma.$transaction(async (tx) => {
      const closedUpdate = { ...metaUpdate };
      if (payload.startDate !== undefined) {
        closedUpdate.startDate = newStartDate;
        const sortedDues = [...loan.dues].sort((a, b) => a.dueNumber - b.dueNumber);
        for (const d of sortedDues) {
          await tx.due.update({
            where: { id: d.id },
            data: { dueDate: calcDueDate(loan.type, newStartDate, d.dueNumber) },
          });
        }
        if (sortedDues.length > 0 && loan.type !== 'HIGH_VALUE') {
          closedUpdate.endDate = calcDueDate(
            loan.type,
            newStartDate,
            sortedDues[sortedDues.length - 1].dueNumber
          );
        }
      }
      if (Object.keys(closedUpdate).length > 0) {
        await tx.loan.update({ where: { id: realId }, data: closedUpdate });
      }
    }, { timeout: 20000 });
    await syncClosedLoanSnapshot();
    return getLoanById(realId);
  }

  const effectiveType = payload.type || loan.type;
  let paidDues = loan.dues.filter((d) => d.status === 'PAID');

  await prisma.$transaction(async (tx) => {
    // ── Handle reopening CLOSED / COMPLETED loan ────────────────────────────
    if (['COMPLETED', 'CLOSED'].includes(loan.status) && payload.status === 'ACTIVE') {
      await tx.closedLoan.deleteMany({ where: { loanId: realId } });

      const allDues = await tx.due.findMany({
        where: { loanId: realId },
        orderBy: { dueNumber: 'asc' },
      });

      const targetPaid = payload.paidDuesCount !== undefined ? Math.max(0, Number(payload.paidDuesCount)) : 2;
      let newTotalCollection = 0;

      for (let i = 0; i < allDues.length; i++) {
        const d = allDues[i];
        if (i < targetPaid) {
          if (d.status === 'PAID') {
            newTotalCollection = round2(newTotalCollection + Number(d.paidAmount || d.amount));
          }
        } else {
          const duePayments = await tx.payment.findMany({
            where: { dueId: d.id },
            select: { id: true },
          });
          const pIds = duePayments.map((p) => p.id);
          if (pIds.length > 0) {
            await tx.receipt.deleteMany({ where: { paymentId: { in: pIds } } });
            await tx.payment.deleteMany({ where: { id: { in: pIds } } });
          }
          await tx.due.update({
            where: { id: d.id },
            data: {
              status: 'PENDING',
              paidDate: null,
              paidAmount: 0,
              paymentMethod: null,
              remarks: null,
            },
          });
          d.status = 'PENDING';
          d.paidDate = null;
          d.paidAmount = 0;
          d.paymentMethod = null;
        }
      }

      loan.dues = allDues;
      paidDues = allDues.filter((d) => d.status === 'PAID');
      metaUpdate.totalCollection = newTotalCollection;
      metaUpdate.status = 'ACTIVE';
    }

    const hasFinancialChanges =
      payload.principal !== undefined ||
      payload.interestRate !== undefined ||
      payload.agreementFee !== undefined ||
      payload.termCount !== undefined ||
      payload.startDate !== undefined ||
      (payload.type !== undefined && payload.type !== loan.type);

    if (!hasFinancialChanges) {
      await tx.loan.update({
        where: { id: realId },
        data: {
          ...metaUpdate,
          updatedAt: new Date(),
        },
      });
      return;
    }

    const todayStart = dateHelper.startOfDay(new Date());

    if (paidDues.length === 0) {
      // Clean slate: recalculate entire due schedule
      let calcResult;
      if (effectiveType === 'WEEKLY') {
        calcResult = weeklyCalc.calculate({
          principal: newPrincipal,
          interestRate: newInterestRate,
          agreementFee: newAgreementFee,
          termCount: newTermCount,
          startDate: newStartDate,
        });
      } else if (effectiveType === 'MONTHLY') {
        calcResult = monthlyCalc.calculate({
          principal: newPrincipal,
          interestRate: newInterestRate !== undefined ? newInterestRate : 15,
          agreementFee: newAgreementFee !== undefined ? newAgreementFee : 100,
          termCount: newTermCount || 5,
          startDate: newStartDate,
        });
      } else if (effectiveType === 'HIGH_VALUE') {
        calcResult = highValueCalc.calculate({
          principal: newPrincipal,
          interestRate: newInterestRate,
          startDate: newStartDate,
        });
      }

      // Delete existing dues and create new due schedule
      await tx.due.deleteMany({ where: { loanId: realId } });
      await tx.due.createMany({
        data: calcResult.dueSchedule.map((d) => ({
          loanId: realId,
          dueNumber: d.dueNumber,
          dueDate: d.dueDate,
          amount: d.amount,
          status: effectiveType === 'HIGH_VALUE'
            ? 'PENDING'
            : (d.dueDate < todayStart ? 'MISSED' : 'PENDING'),
        })),
      });

      await tx.loan.update({
        where: { id: realId },
        data: {
          ...metaUpdate,
          principal: newPrincipal,
          interestRate: newInterestRate,
          agreementFee: newAgreementFee,
          disbursedAmount: calcResult.disbursedAmount,
          installmentAmount: calcResult.installmentAmount,
          endDate: calcResult.endDate || null,
          termCount: newTermCount || null,
          startDate: newStartDate,
          updatedAt: new Date(),
        },
      });
    } else {
      // Some dues already paid: preserve paid dues' payment records while updating amounts & due dates
      if (effectiveType === 'HIGH_VALUE') {
        const interestPaidSoFar = loan.dues.reduce((s, d) => s + Number(d.paidAmount || 0), 0);
        const paidPrincipalSoFar = Math.max(0, round2(Number(loan.totalCollection || 0) - interestPaidSoFar));
        const newOutstanding = Math.max(0, round2(newPrincipal - paidPrincipalSoFar));
        const newMonthlyInterest = highValueCalc.recalculateInterest({
          outstandingPrincipal: newOutstanding,
          interestRate: newInterestRate,
        });

        const sortedDues = [...loan.dues].sort((a, b) => a.dueNumber - b.dueNumber);
        for (const due of sortedDues) {
          const newDueDate = calcDueDate('HIGH_VALUE', newStartDate, due.dueNumber);
          const updateData = { dueDate: newDueDate };
          if (due.status !== 'PAID') {
            updateData.amount = newMonthlyInterest;
          }
          await tx.due.update({
            where: { id: due.id },
            data: updateData,
          });
        }

        await tx.loan.update({
          where: { id: realId },
          data: {
            ...metaUpdate,
            principal: newPrincipal,
            interestRate: newInterestRate,
            disbursedAmount: newPrincipal,
            installmentAmount: newMonthlyInterest,
            startDate: newStartDate,
            updatedAt: new Date(),
          },
        });
      } else {
        // WEEKLY or MONTHLY — update ALL dues (paid + unpaid) to uniform installment
        // AND recalculate every dueDate + endDate from newStartDate.
        let disbursedAmount = newPrincipal;
        if (effectiveType === 'WEEKLY' || effectiveType === 'MONTHLY') {
          const interestAmount = round2((newPrincipal * newInterestRate) / 100);
          disbursedAmount = round2(newPrincipal - interestAmount - newAgreementFee);
        }

        const allDues = [...loan.dues].sort((a, b) => a.dueNumber - b.dueNumber);
        const effectiveTermCount = newTermCount || allDues.length;
        const baseInstallment = round2(newPrincipal / effectiveTermCount);

        // Update existing dues (preserving PAID status/paidDate while recalculating dueDate & amount)
        let runningSum = 0;
        const loopCount = Math.min(allDues.length, effectiveTermCount);
        for (let i = 0; i < loopCount; i++) {
          const due = allDues[i];
          const isLast = i === effectiveTermCount - 1;
          const amt = isLast
            ? round2(newPrincipal - runningSum)
            : baseInstallment;
          runningSum = round2(runningSum + amt);

          const newDueDate = calcDueDate(effectiveType, newStartDate, due.dueNumber);
          const dueUpdate = {
            amount: amt,
            dueDate: newDueDate,
          };
          if (due.status !== 'PAID') {
            dueUpdate.status = newDueDate < todayStart ? 'MISSED' : 'PENDING';
          }
          await tx.due.update({
            where: { id: due.id },
            data: dueUpdate,
          });
        }

        // If termCount increased beyond existing dues, create the extra dues
        if (effectiveTermCount > allDues.length) {
          const extraDues = [];
          for (let i = allDues.length; i < effectiveTermCount; i++) {
            const dueNum = i + 1;
            const isLast = i === effectiveTermCount - 1;
            const amt = isLast
              ? round2(newPrincipal - runningSum)
              : baseInstallment;
            runningSum = round2(runningSum + amt);
            const newDueDate = calcDueDate(effectiveType, newStartDate, dueNum);
            extraDues.push({
              loanId: realId,
              dueNumber: dueNum,
              dueDate: newDueDate,
              amount: amt,
              status: newDueDate < todayStart ? 'MISSED' : 'PENDING',
            });
          }
          await tx.due.createMany({ data: extraDues });
        } else if (effectiveTermCount < allDues.length) {
          // If termCount shrank, delete trailing UNPAID dues beyond effectiveTermCount
          const trailingIds = allDues
            .slice(effectiveTermCount)
            .filter((d) => d.status !== 'PAID')
            .map((d) => d.id);
          if (trailingIds.length > 0) {
            await tx.due.deleteMany({ where: { id: { in: trailingIds } } });
          }
        }

        const newEndDate = calcDueDate(effectiveType, newStartDate, effectiveTermCount);

        await tx.loan.update({
          where: { id: realId },
          data: {
            ...metaUpdate,
            principal: newPrincipal,
            interestRate: newInterestRate,
            agreementFee: newAgreementFee,
            disbursedAmount,
            installmentAmount: baseInstallment,
            termCount: effectiveTermCount,
            startDate: newStartDate,
            endDate: newEndDate,
            updatedAt: new Date(),
          },
        });
      }
    }
  }, { timeout: 20000 });

  // Apply any remaining metadata updates directly (never swallow errors)
  if (Object.keys(metaUpdate).length > 0) {
    await prisma.loan.update({ where: { id: realId }, data: metaUpdate });
  }

  await syncClosedLoanSnapshot();

  return getLoanById(realId);
}

/// Returns the next suggested loan number, e.g. LN-042 (one more than the
/// highest existing numeric loan number across active and closed loans).
async function getNextLoanNumber() {
  const [loans, closed] = await Promise.all([
    prisma.loan.findMany({ select: { loanNumber: true } }),
    prisma.closedLoan.findMany({ select: { loanNumber: true } }),
  ]);
  let maxNum = 0;
  for (const l of [...loans, ...closed]) {
    if (l.loanNumber) {
      const n = parseInt(l.loanNumber.replace(/\D/g, ''), 10);
      if (!isNaN(n) && n > maxNum) maxNum = n;
    }
  }
  const next = maxNum + 1;
  return `LN-${String(next).padStart(3, '0')}`;
}

async function deleteLoan(id) {
  let loan = await prisma.loan.findUnique({
    where: { id },
    include: { dues: { select: { id: true } } },
  });
  if (!loan) {
    loan = await prisma.loan.findFirst({
      where: { loanNumber: { equals: id, mode: 'insensitive' } },
      include: { dues: { select: { id: true } } },
    });
  }

  // If not found in loans table, check if it's in closed_loans
  if (!loan) {
    const closed = await prisma.closedLoan.findFirst({
      where: {
        OR: [
          { id },
          { loanId: id },
          { loanNumber: { equals: id, mode: 'insensitive' } },
        ],
      },
    });
    if (closed) {
      const closedMatch = [{ id: closed.id }, { loanId: closed.loanId }];
      if (closed.loanNumber) {
        closedMatch.push({ loanNumber: { equals: closed.loanNumber, mode: 'insensitive' } });
      }
      await prisma.closedLoan.deleteMany({ where: { OR: closedMatch } });
      return { success: true, message: 'Closed loan record deleted successfully' };
    }
    throw ApiError.notFound('Loan not found');
  }

  const realId = loan.id;
  const loanNum = loan.loanNumber;

  return prisma.$transaction(async (tx) => {
    const dueIds = loan.dues.map((d) => d.id);

    // 1. Find ALL payments associated with this loan (by loanId OR dueId)
    const paymentWhere = [{ loanId: realId }];
    if (dueIds.length > 0) paymentWhere.push({ dueId: { in: dueIds } });
    const payments = await tx.payment.findMany({
      where: { OR: paymentWhere },
      select: { id: true },
    });
    const paymentIds = payments.map((p) => p.id);

    // 2. Delete all receipts linked to these payments
    if (paymentIds.length > 0) {
      await tx.receipt.deleteMany({ where: { paymentId: { in: paymentIds } } });
      await tx.payment.deleteMany({ where: { id: { in: paymentIds } } });
    }

    // 3. Delete all dues for this loan
    await tx.due.deleteMany({ where: { loanId: realId } });

    // 4. Delete closedLoan snapshots matching loanId or loanNumber
    const closedWhere = [{ loanId: realId }];
    if (loanNum) closedWhere.push({ loanNumber: { equals: loanNum, mode: 'insensitive' } });
    await tx.closedLoan.deleteMany({
      where: { OR: closedWhere },
    });

    // 5. Delete the loan record itself
    await tx.loan.delete({ where: { id: realId } });

    return { success: true, message: `Loan ${loanNum || realId} deleted permanently from all tables` };
  });
}

module.exports = { createLoan, updateLoan, getLoanById, listLoans, closeLoan, settleAndCloseLoans, repayPrincipal, addNextHighValueDue, getNextLoanNumber, deleteLoan };

