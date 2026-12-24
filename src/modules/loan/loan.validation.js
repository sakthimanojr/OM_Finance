const Joi = require('joi');

const createLoan = {
  body: Joi.object({
    customerId: Joi.string().allow('', null).optional(),
    customer: Joi.object({
      name: Joi.string().required(),
      phone: Joi.string().required(),
      fatherName: Joi.string().allow('', null).optional(),
      email: Joi.string().email().allow('', null).optional(),
      address: Joi.string().allow('', null).optional(),
      aadhaar: Joi.string().allow('', null).optional(),
      pan: Joi.string().allow('', null).optional(),
      occupation: Joi.string().allow('', null).optional(),
      monthlyIncome: Joi.number().allow(null).optional(),
      emergencyContact: Joi.string().allow('', null).optional(),
      guarantorName: Joi.string().allow('', null).optional(),
      guarantorPhone: Joi.string().allow('', null).optional(),
      password: Joi.string().allow('', null).optional(),
    }).optional(),
    loanNumber: Joi.string().trim().min(1).max(50).required().messages({
      'string.empty': 'Loan number is required',
      'any.required': 'Loan number is required',
    }),
    type: Joi.string().valid('WEEKLY', 'MONTHLY', 'HIGH_VALUE').required(),
    principal: Joi.number().positive().required(),
    interestRate: Joi.number().min(0).required(),
    agreementFee: Joi.number().min(0).default(0),
    termCount: Joi.when('type', {
      is: Joi.string().valid('WEEKLY', 'MONTHLY'),
      then: Joi.number().integer().min(1).required(),
      otherwise: Joi.number().integer().min(1).optional(),
    }),
    startDate: Joi.date().required(),
    disbursementMethod: Joi.string().valid('CASH', 'BANK', 'BANK_TRANSFER').default('CASH').optional(),
  }),
};

const listLoans = {
  query: Joi.object({
    customerId: Joi.string().allow('', null).optional(),
    status: Joi.string().valid('ACTIVE', 'COMPLETED', 'CLOSED', 'OVERDUE', 'ALL').optional(),
    type: Joi.string().valid('WEEKLY', 'MONTHLY', 'HIGH_VALUE').optional(),
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(1000).default(500),
  }),
};

const loanIdParam = {
  params: Joi.object({
    id: Joi.string().trim().min(1).required(),
  }),
};

const closeLoan = {
  params: Joi.object({
    id: Joi.string().trim().min(1).required(),
  }),
  body: Joi.object({
    remarks: Joi.string().max(500).optional(),
  }),
};

const batchCloseLoans = {
  body: Joi.object({
    loanIds: Joi.array().items(Joi.string().required()).min(1).required(),
    paymentMethod: Joi.string()
      .valid('BANK_TRANSFER', 'CASH', 'UPI', 'ONLINE', 'SPLIT')
      .default('BANK_TRANSFER'),
    cashAmount: Joi.number().min(0).optional(),
    accountAmount: Joi.number().min(0).optional(),
    paidAt: Joi.date().optional(),
    remarks: Joi.string().allow('', null).optional(),
  }).custom((val, helpers) => {
    if (val.paymentMethod === 'SPLIT') {
      const total = (Number(val.cashAmount) || 0) + (Number(val.accountAmount) || 0);
      if (total <= 0) {
        return helpers.message('Total payment amount (cash + account) must be greater than zero for SPLIT');
      }
    }
    return val;
  }),
};

const repayPrincipal = {
  params: Joi.object({
    id: Joi.string().uuid().required(),
  }),
  body: Joi.object({
    amount: Joi.number().positive().required(),
    paymentMethod: Joi.string().valid('UPI', 'CASH', 'BANK_TRANSFER', 'MANUAL').required(),
  }),
};

const updateLoan = {
  params: Joi.object({
    id: Joi.string().trim().min(1).required(),
  }),
  body: Joi.object({
    // Financial fields
    principal: Joi.number().positive().optional(),
    interestRate: Joi.number().min(0).optional(),
    agreementFee: Joi.number().min(0).optional(),
    termCount: Joi.number().integer().min(1).optional(),
    startDate: Joi.date().optional(),
    // Metadata fields (super admin full edit)
    loanNumber: Joi.string().trim().min(1).max(50).optional().messages({
      'string.empty': 'Loan number cannot be empty',
    }),
    customerName: Joi.string().max(200).allow('', null).optional(),
    customerPhone: Joi.string().max(20).allow('', null).optional(),
    type: Joi.string().valid('WEEKLY', 'MONTHLY', 'HIGH_VALUE').optional(),
    disbursementMethod: Joi.string().valid('CASH', 'BANK', 'BANK_TRANSFER').optional(),
    status: Joi.string().valid('ACTIVE', 'OVERDUE', 'COMPLETED', 'CLOSED').optional(),
    paidDuesCount: Joi.number().integer().min(0).optional(),
  }).min(1),
};

module.exports = { createLoan, updateLoan, listLoans, loanIdParam, closeLoan, batchCloseLoans, repayPrincipal };


