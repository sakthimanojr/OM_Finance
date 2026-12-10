const Joi = require('joi');

const initiate = {
  body: Joi.object({
    dueId: Joi.string().uuid().required(),
    method: Joi.string().valid('UPI', 'CASH', 'BANK_TRANSFER', 'MANUAL').required(),
    amount: Joi.number().positive().required(),
  }),
};

const confirm = {
  body: Joi.object({
    paymentId: Joi.string().uuid().required(),
    upiRefNumber: Joi.string().max(100).optional(),
    paidAt: Joi.string().isoDate().optional(), // allow backdating: admin can set actual payment date
  }),
};

const collectSplit = {
  body: Joi.object({
    dueId: Joi.string().uuid().required(),
    cashAmount: Joi.number().min(0).default(0),
    accountAmount: Joi.number().min(0).default(0),
    upiRefNumber: Joi.string().max(100).optional(),
    paidAt: Joi.string().isoDate().optional(),
  }).custom((val, helpers) => {
    const total = (Number(val.cashAmount) || 0) + (Number(val.accountAmount) || 0);
    if (total <= 0) {
      return helpers.message('Total payment amount (cash + account) must be greater than zero');
    }
    return val;
  }),
};

const listPayments = {
  query: Joi.object({
    customerId: Joi.string().uuid().optional(),
    loanId: Joi.string().uuid().optional(),
    status: Joi.string().valid('INITIATED', 'SUCCESS', 'FAILED').optional(),
    month: Joi.string().valid('current').optional(),
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(500).default(20),
  }),
};

module.exports = { initiate, confirm, collectSplit, listPayments };
