jest.mock('../../src/config/database', () => require('../mocks/prismaMock'));

const prisma = require('../../src/config/database');
const paymentService = require('../../src/modules/payment/payment.service');
const paymentSchemas = require('../../src/modules/payment/payment.validation');
const receiptService = require('../../src/modules/receipt/receipt.service');
const notificationService = require('../../src/modules/notification/notification.service');
const closedLoanService = require('../../src/modules/closedLoan/closedLoan.service');

describe('Split Due Payment (Cash in Bag + Account/UPI)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('collectSplit validation requires positive combined amount', () => {
    const valid = paymentSchemas.collectSplit.body.validate({
      dueId: '11111111-1111-4111-8111-111111111111',
      cashAmount: 1000,
      accountAmount: 500,
    });
    expect(valid.error).toBeUndefined();

    const invalid = paymentSchemas.collectSplit.body.validate({
      dueId: '11111111-1111-4111-8111-111111111111',
      cashAmount: 0,
      accountAmount: 0,
    });
    expect(invalid.error).toBeDefined();
  });

  test('collectSplitPayment records 1000 CASH + 500 BANK_TRANSFER and marks 1500 due PAID', async () => {
    const dueId = '11111111-1111-4111-8111-111111111111';
    const loanId = '22222222-2222-4222-8222-222222222222';
    const customerId = '33333333-3333-4333-8333-333333333333';

    prisma.due.findUnique
      .mockResolvedValueOnce({
        id: dueId,
        loanId,
        amount: 1500,
        paidAmount: 0,
        status: 'PENDING',
        loan: {
          id: loanId,
          customerId,
          type: 'WEEKLY',
          customer: { id: customerId, name: 'Sakthi', phone: '8015810364' },
        },
      })
      .mockResolvedValueOnce({
        id: dueId,
        loanId,
        amount: 1500,
        paidAmount: 0,
        status: 'PENDING',
      });

    prisma.payment.create
      .mockResolvedValueOnce({ id: 'pay-cash-1', amount: 1000, method: 'CASH', status: 'SUCCESS' })
      .mockResolvedValueOnce({ id: 'pay-bank-1', amount: 500, method: 'BANK_TRANSFER', status: 'SUCCESS' });

    prisma.due.update.mockResolvedValueOnce({
      id: dueId,
      status: 'PAID',
      paidAmount: 1500,
      paymentMethod: 'CASH',
    });
    prisma.loan.update.mockResolvedValue({});
    prisma.due.count.mockResolvedValueOnce(2).mockResolvedValueOnce(0);

    const recSpy = jest
      .spyOn(receiptService, 'generateReceipt')
      .mockResolvedValueOnce({ receiptNumber: 'REC-001' })
      .mockResolvedValueOnce({ receiptNumber: 'REC-002' });
    const notifSpy = jest.spyOn(notificationService, 'sendPaymentSuccess').mockResolvedValueOnce();

    const result = await paymentService.collectSplitPayment({
      dueId,
      cashAmount: 1000,
      accountAmount: 500,
    });

    expect(prisma.payment.create).toHaveBeenCalledTimes(2);
    expect(prisma.payment.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({ dueId, amount: 1000, method: 'CASH', status: 'SUCCESS' }),
      })
    );
    expect(prisma.payment.create).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({ dueId, amount: 500, method: 'BANK_TRANSFER', status: 'SUCCESS' }),
      })
    );
    expect(prisma.due.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: dueId },
        data: expect.objectContaining({ status: 'PAID', paidAmount: 1500 }),
      })
    );
    expect(prisma.loan.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: loanId },
        data: { totalCollection: { increment: 1500 } },
      })
    );
    expect(recSpy).toHaveBeenCalledTimes(2);
    expect(notifSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: customerId }),
      expect.objectContaining({ amount: 1500 }),
      'REC-001'
    );
    expect(result.cashAmount).toBe(1000);
    expect(result.accountAmount).toBe(500);
    expect(result.totalPaid).toBe(1500);
    expect(result.due.paidAmount).toBe(1500);

    recSpy.mockRestore();
    notifSpy.mockRestore();
  });

  test('collectSplitPayment keeps due MISSED when partial split is less than total due', async () => {
    const dueId = '11111111-1111-4111-8111-111111111111';
    const loanId = '22222222-2222-4222-8222-222222222222';
    const customerId = '33333333-3333-4333-8333-333333333333';

    prisma.due.findUnique
      .mockResolvedValueOnce({
        id: dueId,
        loanId,
        amount: 1500,
        paidAmount: 0,
        status: 'PENDING',
        loan: {
          id: loanId,
          customerId,
          type: 'WEEKLY',
          customer: { id: customerId, name: 'Divakar', phone: '8015810397' },
        },
      })
      .mockResolvedValueOnce({
        id: dueId,
        loanId,
        amount: 1500,
        paidAmount: 0,
        status: 'PENDING',
      });

    prisma.payment.create
      .mockResolvedValueOnce({ id: 'pay-cash-2', amount: 600, method: 'CASH', status: 'SUCCESS' })
      .mockResolvedValueOnce({ id: 'pay-bank-2', amount: 400, method: 'BANK_TRANSFER', status: 'SUCCESS' });

    prisma.due.update.mockResolvedValueOnce({
      id: dueId,
      status: 'MISSED',
      paidAmount: 1000,
      paymentMethod: 'CASH',
    });
    prisma.loan.update.mockResolvedValue({});
    prisma.due.count.mockResolvedValueOnce(1).mockResolvedValueOnce(1);

    const recSpy = jest
      .spyOn(receiptService, 'generateReceipt')
      .mockResolvedValue({ receiptNumber: 'REC-003' });
    const notifSpy = jest.spyOn(notificationService, 'sendPaymentSuccess').mockResolvedValueOnce();
    jest.spyOn(closedLoanService, 'createSnapshot').mockResolvedValueOnce();

    const result = await paymentService.collectSplitPayment({
      dueId,
      cashAmount: 600,
      accountAmount: 400,
    });

    expect(prisma.due.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'MISSED', paidAmount: 1000 }),
      })
    );
    expect(result.totalPaid).toBe(1000);
    expect(result.due.status).toBe('MISSED');

    recSpy.mockRestore();
    notifSpy.mockRestore();
  });
});
