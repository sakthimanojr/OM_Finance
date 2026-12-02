const loanService = require('./loan.service');
const ApiResponse = require('../../utils/apiResponse');
const ApiError = require('../../utils/apiError');
const prisma = require('../../config/database');

async function createLoan(req, res, next) {
  try {
    const loan = await loanService.createLoan(req.body);
    if (req.audit) await req.audit('CREATE_LOAN', 'Loan', loan.id, { type: loan.type, principal: loan.principal });
    return ApiResponse.success(res, { statusCode: 201, message: 'Loan created', data: loan });
  } catch (err) {
    next(err);
  }
}

async function getLoan(req, res, next) {
  try {
    const loan = await loanService.getLoanById(req.params.id);
    if (req.user.role === 'CUSTOMER') {
      const own = await prisma.customer.findUnique({ where: { userId: req.user.id } });
      if (!own || loan.customerId !== own.id) throw ApiError.forbidden('Access denied');
    }
    return ApiResponse.success(res, { data: loan });
  } catch (err) {
    next(err);
  }
}

async function listLoans(req, res, next) {
  try {
    const query = { ...req.query };
    if (req.user.role === 'CUSTOMER') {
      const own = await prisma.customer.findUnique({ where: { userId: req.user.id } });
      if (!own) throw ApiError.notFound('Customer profile not found');
      query.customerId = own.id;
    }
    const result = await loanService.listLoans(query);
    return ApiResponse.success(res, {
      data: result.items,
      meta: { total: result.total, page: result.page, limit: result.limit, totalPages: result.totalPages },
    });
  } catch (err) {
    next(err);
  }
}

async function closeLoan(req, res, next) {
  try {
    const loan = await loanService.closeLoan(req.params.id, req.body.remarks);
    if (req.audit) await req.audit('CLOSE_LOAN', 'Loan', loan.id, { remarks: req.body.remarks });
    return ApiResponse.success(res, { message: 'Loan closed', data: loan });
  } catch (err) {
    next(err);
  }
}

async function batchCloseLoans(req, res, next) {
  try {
    const { loanIds, paymentMethod = 'BANK_TRANSFER', paidAt, billNumber, remarks } = req.body;
    const result = await loanService.settleAndCloseLoans({
      loanIds,
      paymentMethod,
      paidAt,
      billNumber,
      remarks,
    });
    if (req.audit) {
      await req.audit('BATCH_CLOSE_LOANS', 'Loan', null, {
        closedCount: result.closedCount,
        totalAmountSettled: result.totalAmountSettled,
        billNumber: result.billNumber ?? null,
        paidAt: result.paidAt ?? null,
      });
    }
    return ApiResponse.success(res, {
      message: `Successfully closed ${result.closedCount} loans (Total ₹${result.totalAmountSettled.toFixed(2)} settled via ${paymentMethod})`,
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

async function repayPrincipal(req, res, next) {
  try {
    const result = await loanService.repayPrincipal(req.params.id, req.body.amount, req.body.paymentMethod);
    if (req.audit) await req.audit('REPAY_PRINCIPAL', 'Loan', req.params.id, { amount: req.body.amount });
    return ApiResponse.success(res, { message: 'Principal repayment recorded', data: result });
  } catch (err) {
    next(err);
  }
}

async function updateLoan(req, res, next) {
  try {
    const loan = await loanService.updateLoan(req.params.id, req.body);
    if (req.audit) await req.audit('UPDATE_LOAN', 'Loan', loan.id, { changes: req.body });
    return ApiResponse.success(res, { message: 'Loan updated successfully', data: loan });
  } catch (err) {
    next(err);
  }
}

async function nextLoanNumber(req, res, next) {
  try {
    const number = await loanService.getNextLoanNumber();
    return ApiResponse.success(res, { data: { loanNumber: number } });
  } catch (err) {
    next(err);
  }
}

async function deleteLoan(req, res, next) {
  try {
    const result = await loanService.deleteLoan(req.params.id);
    if (req.audit) await req.audit('DELETE_LOAN', 'Loan', req.params.id, {});
    return ApiResponse.success(res, { message: 'Loan deleted successfully', data: result });
  } catch (err) {
    next(err);
  }
}

async function nextBillNumber(req, res, next) {
  try {
    const number = await loanService.getNextBillNumber();
    return ApiResponse.success(res, { data: { billNumber: number } });
  } catch (err) {
    next(err);
  }
}

async function updateDueBillNumber(req, res, next) {
  try {
    const { dueId } = req.params;
    const { billNumber } = req.body;
    const due = await loanService.updateDueBillNumber(dueId, billNumber);
    if (req.audit) await req.audit('UPDATE_DUE_BILL_NUMBER', 'Due', dueId, { billNumber });
    return ApiResponse.success(res, { message: 'Bill number updated', data: due });
  } catch (err) {
    next(err);
  }
}

module.exports = { createLoan, updateLoan, getLoan, listLoans, closeLoan, batchCloseLoans, repayPrincipal, nextLoanNumber, nextBillNumber, updateDueBillNumber, deleteLoan };

