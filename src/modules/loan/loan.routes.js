const express = require('express');
const controller = require('./loan.controller');
const validate = require('../../middlewares/validate.middleware');
const schemas = require('./loan.validation');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleGuard = require('../../middlewares/role.middleware');

const router = express.Router();
router.use(authMiddleware);

/**
 * @openapi
 * /loans:
 *   post:
 *     summary: Create a new loan (disburses funds, generates due schedule)
 *     tags: [Loans]
 */
router.post('/', roleGuard('SUPER_ADMIN'), validate(schemas.createLoan), controller.createLoan);
router.post('/batch-close', roleGuard('SUPER_ADMIN'), validate(schemas.batchCloseLoans), controller.batchCloseLoans);
router.get('/next-number', controller.nextLoanNumber);
router.get('/next-bill-number', controller.nextBillNumber);
router.get('/', validate(schemas.listLoans), controller.listLoans);
router.get('/:id', validate(schemas.loanIdParam), controller.getLoan);
router.patch('/:id', roleGuard('SUPER_ADMIN'), validate(schemas.updateLoan), controller.updateLoan);
router.delete('/:id', roleGuard('SUPER_ADMIN'), validate(schemas.loanIdParam), controller.deleteLoan);
router.patch('/:id/close', roleGuard('SUPER_ADMIN'), validate(schemas.closeLoan), controller.closeLoan);
router.post(
  '/:id/repay-principal',
  roleGuard('SUPER_ADMIN', 'VIEW_ADMIN'),
  validate(schemas.repayPrincipal),
  controller.repayPrincipal
);
router.patch('/due/:dueId/bill-number', roleGuard('SUPER_ADMIN', 'VIEW_ADMIN'), controller.updateDueBillNumber);


module.exports = router;
