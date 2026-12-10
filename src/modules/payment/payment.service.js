const QRCode = require('qrcode');
const prisma = require('../../config/database');
const ApiError = require('../../utils/apiError');
const env = require('../../config/env');
const receiptService = require('../receipt/receipt.service');
const notificationService = require('../notification/notification.service');
const closedLoanService = require('../closedLoan/closedLoan.service');
const razorpay = require('./razorpay.adapter');
const dateHelper = require('../../utils/dateHelper');
const { round2 } = require('../../utils/currencyFormatter');

/**
 * Builds a standard UPI deep-link (upi://pay?...) and a QR code data URL for it.
 * This is the FALLBACK path used only when Razorpay isn't configured (see
 * razorpay.adapter.js + initiatePayment below). It generates a payment
 * REQUEST only — an admin must manually confirm funds received via
 * POST /payments/confirm. When Razorpay IS configured, initiatePayment
 * creates a real order instead, and confirmation happens automatically via
 * the signature-verified webhook in payment.controller.js.
 */
async function buildUpiIntent(amount, note) {
  const params = new URLSearchParams({
    pa: env.UPI_ID,
    pn: env.UPI_PAYEE_NAME,
    am: String(amount),
    cu: 'INR',
    tn: note || 'Loan repayment',
  });
  const upiUrl = `upi://pay?${params.toString()}`;
  const qrCodeDataUrl = await QRCode.toDataURL(upiUrl);
  return { upiUrl, qrCodeDataUrl };
}

async function initiatePayment({ dueId, method, amount }) {
  const due = await prisma.due.findUnique({ where: { id: dueId }, include: { loan: true } });
  if (!due) throw ApiError.notFound('Due not found');
  const dueTotal = Number(due.amount);
  const alreadyPaid = Number(due.paidAmount || 0);
  const remaining = Math.max(0, round2(dueTotal - alreadyPaid));
  if (due.status === 'PAID' || remaining <= 0) {
    throw ApiError.badRequest('This due has already been paid');
  }
  const parsedAmount = round2(Number(amount));
  if (!parsedAmount || parsedAmount <= 0) {
    throw ApiError.badRequest('Payment amount must be greater than zero');
  }

  let gatewayOrderId = null;
  let razorpayOrder = null;
  let upiPayload = null;

  if (method === 'UPI' && razorpay.isConfigured()) {
    razorpayOrder = await razorpay.createOrder({
      amount,
      receipt: `due_${due.id}`,
      notes: { dueId: due.id, loanId: due.loanId },
    });
    gatewayOrderId = razorpayOrder.id;
  } else if (method === 'UPI') {
    // No PSP configured — fall back to a static UPI-intent QR that the
    // customer pays manually, with an admin confirming receipt afterwards.
    upiPayload = await buildUpiIntent(amount, `Due #${due.dueNumber}`);
  }

  const payment = await prisma.payment.create({
    data: {
      dueId,
      loanId: due.loanId,
      customerId: due.loan.customerId,
      amount,
      method,
      status: 'INITIATED',
      gatewayOrderId,
    },
  });

  return {
    payment,
    upiPayload,
    razorpayOrder: razorpayOrder
      ? {
          orderId: razorpayOrder.id,
          amount: razorpayOrder.amount,
          currency: razorpayOrder.currency,
          keyId: env.RAZORPAY_KEY_ID,
        }
      : null,
  };
}

/**
 * Confirms a payment (manual admin confirmation, or after PSP webhook signature
 * verification in a production integration). Marks the due as PAID, updates
 * loan totals, generates a receipt, and notifies the customer.
 */
async function confirmPayment(paymentId, upiRefNumber, confirmedByAdminId = null, paidAt = null) {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: { due: true, loan: true, customer: true },
  });
  if (!payment) throw ApiError.notFound('Payment not found');
  return _confirmPaymentCore(payment, { upiRefNumber, paidAt });
}

/**
 * Confirms a payment that was paid through Razorpay, looked up by the
 * gateway's order id. Called only after the webhook signature has been
 * verified by the caller (see razorpay.adapter.js + payment.controller.js).
 */
async function confirmPaymentByOrderId(gatewayOrderId, { razorpayPaymentId, gatewaySignature } = {}) {
  const payment = await prisma.payment.findUnique({
    where: { gatewayOrderId },
    include: { due: true, loan: true, customer: true },
  });
  if (!payment) {
    throw ApiError.notFound(`No payment found for Razorpay order ${gatewayOrderId}`);
  }
  return _confirmPaymentCore(payment, { upiRefNumber: razorpayPaymentId, gatewaySignature });
}

async function _applyDueAndLoanUpdate(
  tx,
  { dueId, loanId, loanType, paidNow, effectivePaidAt, paymentMethod }
) {
  const existingDue = await tx.due.findUnique({ where: { id: dueId } });
  const dueTotal = Number(existingDue?.amount || 0);
  const prevPaid = existingDue && existingDue.status !== 'PAID' ? Number(existingDue.paidAmount || 0) : 0;
  const newPaidAmount = round2(prevPaid + Number(paidNow));
  const isFullyPaid = newPaidAmount >= dueTotal - 0.01;

  const updatedDue = await tx.due.update({
    where: { id: dueId },
    data: {
      status: isFullyPaid ? 'PAID' : 'MISSED',
      paidDate: effectivePaidAt,
      paidAmount: newPaidAmount,
      paymentMethod,
    },
  });

  await tx.loan.update({
    where: { id: loanId },
    data: { totalCollection: { increment: paidNow } },
  });

  const remainingPending = await tx.due.count({
    where: { loanId, status: { in: ['PENDING', 'MISSED'] } },
  });
  const isHighValue = loanType === 'HIGH_VALUE';
  if (!isHighValue && remainingPending === 0) {
    await tx.loan.update({ where: { id: loanId }, data: { status: 'COMPLETED' } });
  } else {
    const startOfDay = dateHelper.startOfISTDay();
    const remainingMissed = await tx.due.count({
      where: isHighValue
        ? { loanId, status: 'MISSED' }
        : {
            loanId,
            OR: [
              { status: 'MISSED' },
              { status: 'PENDING', dueDate: { lt: startOfDay } },
            ],
          },
    });
    await tx.loan.update({
      where: { id: loanId },
      data: { status: remainingMissed === 0 ? 'ACTIVE' : 'OVERDUE' },
    });
  }

  return { updatedDue, loanCompleted: !isHighValue && remainingPending === 0 };
}

async function _finalizePaymentSideEffects({
  payments,
  totalPaidNow,
  loanId,
  customer,
  loanCompleted,
}) {
  let primaryReceipt = null;
  for (const p of payments) {
    const rec = await receiptService.generateReceipt(p.id);
    if (!primaryReceipt) primaryReceipt = rec;
  }

  if (customer) {
    await notificationService.sendPaymentSuccess(
      customer,
      { ...payments[0], amount: totalPaidNow },
      primaryReceipt?.receiptNumber || ''
    );
  }

  if (loanCompleted) {
    try {
      await closedLoanService.createSnapshot(loanId);
      if (customer?.id) {
        await notificationService.sendManual(
          customer.id,
          `Your loan has been fully repaid and closed. Thank you for your timely payments!`,
          'SMS'
        );
      }
    } catch (archiveErr) {
      const logger = require('../../utils/logger');
      logger.error(`Failed to archive closed loan ${loanId}: ${archiveErr.message}`);
    }
  }

  return primaryReceipt;
}

async function _confirmPaymentCore(payment, { upiRefNumber, gatewaySignature, paidAt } = {}) {
  if (payment.status === 'SUCCESS') {
    // Idempotent: webhooks can be delivered more than once.
    return { payment, receipt: await receiptService.getReceiptByPaymentId(payment.id).catch(() => null) };
  }

  // Use the admin-supplied date if provided, otherwise default to now.
  const effectivePaidAt = (paidAt && !isNaN(new Date(paidAt).getTime()))
    ? new Date(paidAt)
    : new Date();

  const result = await prisma.$transaction(async (tx) => {
    const updatedPayment = await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: 'SUCCESS',
        paidAt: effectivePaidAt,
        upiRefNumber: upiRefNumber || null,
        gatewaySignature: gatewaySignature || null,
      },
    });

    const { loanCompleted } = await _applyDueAndLoanUpdate(tx, {
      dueId: payment.dueId,
      loanId: payment.loanId,
      loanType: payment.loan?.type,
      paidNow: Number(payment.amount),
      effectivePaidAt,
      paymentMethod: payment.method,
    });

    return { updatedPayment, loanCompleted };
  });

  const receipt = await _finalizePaymentSideEffects({
    payments: [result.updatedPayment],
    totalPaidNow: Number(result.updatedPayment.amount),
    loanId: payment.loanId,
    customer: payment.customer,
    loanCompleted: result.loanCompleted,
  });

  return { payment: result.updatedPayment, receipt };
}

/**
 * Atomically collects a split (or single-channel) due payment across Cash (Bag)
 * and Account/Bank Transfer (UPI), creating separate Payment rows for daybook
 * accounting while recording the combined paid amount on the Due.
 */
async function collectSplitPayment({
  dueId,
  cashAmount = 0,
  accountAmount = 0,
  upiRefNumber = null,
  paidAt = null,
}) {
  const due = await prisma.due.findUnique({
    where: { id: dueId },
    include: { loan: { include: { customer: true } } },
  });
  if (!due) throw ApiError.notFound('Due not found');

  const dueTotal = Number(due.amount);
  const alreadyPaid = Number(due.paidAmount || 0);
  const remaining = Math.max(0, round2(dueTotal - alreadyPaid));
  if (due.status === 'PAID' || remaining <= 0) {
    throw ApiError.badRequest('This due has already been paid');
  }

  const cash = round2(Math.max(0, Number(cashAmount) || 0));
  const account = round2(Math.max(0, Number(accountAmount) || 0));
  const totalPaid = round2(cash + account);
  if (totalPaid <= 0) {
    throw ApiError.badRequest('Total payment amount (cash + account) must be greater than zero');
  }

  const effectivePaidAt = (paidAt && !isNaN(new Date(paidAt).getTime()))
    ? new Date(paidAt)
    : new Date();

  const dueMethod = cash > 0 && account > 0
    ? (cash >= account ? 'CASH' : 'BANK_TRANSFER')
    : (cash > 0 ? 'CASH' : 'BANK_TRANSFER');

  const result = await prisma.$transaction(async (tx) => {
    const createdPayments = [];
    if (cash > 0) {
      const cashPayment = await tx.payment.create({
        data: {
          dueId,
          loanId: due.loanId,
          customerId: due.loan.customerId,
          amount: cash,
          method: 'CASH',
          status: 'SUCCESS',
          paidAt: effectivePaidAt,
        },
      });
      createdPayments.push(cashPayment);
    }

    if (account > 0) {
      const accountPayment = await tx.payment.create({
        data: {
          dueId,
          loanId: due.loanId,
          customerId: due.loan.customerId,
          amount: account,
          method: 'BANK_TRANSFER',
          status: 'SUCCESS',
          paidAt: effectivePaidAt,
          upiRefNumber: upiRefNumber || null,
        },
      });
      createdPayments.push(accountPayment);
    }

    const { updatedDue, loanCompleted } = await _applyDueAndLoanUpdate(tx, {
      dueId,
      loanId: due.loanId,
      loanType: due.loan?.type,
      paidNow: totalPaid,
      effectivePaidAt,
      paymentMethod: dueMethod,
    });

    return { createdPayments, updatedDue, loanCompleted };
  });

  const receipt = await _finalizePaymentSideEffects({
    payments: result.createdPayments,
    totalPaidNow: totalPaid,
    loanId: due.loanId,
    customer: due.loan.customer,
    loanCompleted: result.loanCompleted,
  });

  return {
    payment: result.createdPayments[0],
    payments: result.createdPayments,
    due: result.updatedDue,
    receipt,
    cashAmount: cash,
    accountAmount: account,
    totalPaid,
  };
}

async function listPayments({ customerId, loanId, status, page, limit }) {
  page = parseInt(page, 10) || 1;
  limit = parseInt(limit, 10) || 20;
  const where = {};
  if (customerId) where.customerId = customerId;
  if (loanId) where.loanId = loanId;
  if (status) where.status = status;
  if (arguments[0].month === 'current') {
    const now = new Date();
    where.paidAt = { gte: new Date(now.getFullYear(), now.getMonth(), 1) };
    where.status = 'SUCCESS';
  }

  const [items, total] = await Promise.all([
    prisma.payment.findMany({
      where,
      include: { due: true, receipt: true, customer: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.payment.count({ where }),
  ]);

  return { items, total, page, limit, totalPages: Math.ceil(total / limit) };
}

async function getPaymentById(id) {
  const payment = await prisma.payment.findUnique({
    where: { id },
    include: { due: true, loan: true, customer: true, receipt: true },
  });
  if (!payment) throw ApiError.notFound('Payment not found');
  return payment;
}

module.exports = {
  buildUpiIntent,
  initiatePayment,
  confirmPayment,
  confirmPaymentByOrderId,
  collectSplitPayment,
  listPayments,
  getPaymentById,
};
