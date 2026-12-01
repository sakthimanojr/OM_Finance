const prisma = require('../../config/database');
const ApiError = require('../../utils/apiError');

/**
 * Creates a full snapshot of a loan when it gets closed/completed.
 * Stores customer details, loan details, full payment history and due schedule.
 */
async function createSnapshot(loanId) {
  // Check if already archived
  const existing = await prisma.closedLoan.findUnique({ where: { loanId } });
  if (existing) return existing;

  const loan = await prisma.loan.findUnique({
    where: { id: loanId },
    include: {
      customer: { select: { id: true, name: true, phone: true } },
      dues: { orderBy: { dueNumber: 'asc' } },
      payments: {
        include: { receipt: true },
        orderBy: { createdAt: 'asc' },
      },
    },
  });

  if (!loan) throw ApiError.notFound('Loan not found');

  const closedLoan = await prisma.closedLoan.create({
    data: {
      loanId: loan.id,
      customerId: loan.customerId,
      customerName: loan.borrowerName || loan.customer.name,
      customerPhone: loan.borrowerPhone || loan.customer.phone,
      loanType: loan.type,
      loanNumber: loan.loanNumber || null,
      principal: loan.principal,
      interestRate: loan.interestRate,
      disbursedAmount: loan.disbursedAmount,
      totalCollected: loan.totalCollection,
      startDate: loan.startDate,
      endDate: loan.endDate,
      paymentHistory: loan.payments.map((p) => ({
        id: p.id,
        amount: p.amount,
        method: p.method,
        status: p.status,
        paidAt: p.paidAt,
        upiRefNumber: p.upiRefNumber,
        receiptNumber: p.receipt?.receiptNumber || null,
      })),
      dueSchedule: loan.dues.map((d) => ({
        dueNumber: d.dueNumber,
        dueDate: d.dueDate,
        amount: d.amount,
        status: d.status,
        paidDate: d.paidDate,
        paidAmount: d.paidAmount,
        paymentMethod: d.paymentMethod,
      })),
    },
  });

  return closedLoan;
}

async function listClosedLoans({ page = 1, limit = 20, customerName } = {}) {
  page = parseInt(page, 10) || 1;
  limit = parseInt(limit, 10) || 20;
  const where = {};
  if (customerName) {
    where.customerName = { contains: customerName, mode: 'insensitive' };
  }

  const [items, total] = await Promise.all([
    prisma.closedLoan.findMany({
      where,
      orderBy: { loanNumber: 'asc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.closedLoan.count({ where }),
  ]);

  return { items, total, page, limit, totalPages: Math.ceil(total / limit) };
}

async function getClosedLoan(id) {
  const closedLoan = await prisma.closedLoan.findUnique({ where: { id } });
  if (!closedLoan) throw ApiError.notFound('Closed loan not found');
  return closedLoan;
}

async function deleteClosedLoan(id) {
  const closedLoan = await prisma.closedLoan.findFirst({
    where: {
      OR: [
        { id },
        { loanId: id },
        { loanNumber: { equals: id, mode: 'insensitive' } },
      ],
    },
  });
  if (!closedLoan) throw ApiError.notFound('Closed loan not found');

  return prisma.$transaction(async (tx) => {
    // 1. Delete from closed_loans (matching id, loanId, or loanNumber)
    const closedMatch = [{ id: closedLoan.id }, { loanId: closedLoan.loanId }];
    if (closedLoan.loanNumber) {
      closedMatch.push({ loanNumber: { equals: closedLoan.loanNumber, mode: 'insensitive' } });
    }
    await tx.closedLoan.deleteMany({ where: { OR: closedMatch } });

    // 2. Also clean up any lingering loan record matching this loanId or loanNumber
    const loanMatch = [{ id: closedLoan.loanId }];
    if (closedLoan.loanNumber) {
      loanMatch.push({ loanNumber: { equals: closedLoan.loanNumber, mode: 'insensitive' } });
    }

    const matchingLoans = await tx.loan.findMany({
      where: { OR: loanMatch },
      include: { dues: { select: { id: true } } },
    });

    for (const loan of matchingLoans) {
      const dueIds = loan.dues.map((d) => d.id);
      const paymentWhere = [{ loanId: loan.id }];
      if (dueIds.length > 0) paymentWhere.push({ dueId: { in: dueIds } });

      const payments = await tx.payment.findMany({
        where: { OR: paymentWhere },
        select: { id: true },
      });
      const paymentIds = payments.map((p) => p.id);
      if (paymentIds.length > 0) {
        await tx.receipt.deleteMany({ where: { paymentId: { in: paymentIds } } });
        await tx.payment.deleteMany({ where: { id: { in: paymentIds } } });
      }
      await tx.due.deleteMany({ where: { loanId: loan.id } });
      await tx.loan.delete({ where: { id: loan.id } });
    }

    return { success: true, message: 'Closed loan deleted successfully' };
  });
}

module.exports = { createSnapshot, listClosedLoans, getClosedLoan, deleteClosedLoan };
