jest.mock('../../src/config/database', () => require('../mocks/prismaMock'));

const prisma = require('../../src/config/database');
const loanService = require('../../src/modules/loan/loan.service');
const loanSchemas = require('../../src/modules/loan/loan.validation');

describe('Batch Close Loans — Cash, Account, and Split', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('batchCloseLoans validation allows CASH, BANK_TRANSFER, and SPLIT with positive total', () => {
    expect(
      loanSchemas.batchCloseLoans.body.validate({
        loanIds: ['loan-1'],
        paymentMethod: 'CASH',
      }).error
    ).toBeUndefined();

    expect(
      loanSchemas.batchCloseLoans.body.validate({
        loanIds: ['loan-1'],
        paymentMethod: 'SPLIT',
        cashAmount: 1000,
        accountAmount: 500,
      }).error
    ).toBeUndefined();

    expect(
      loanSchemas.batchCloseLoans.body.validate({
        loanIds: ['loan-1'],
        paymentMethod: 'SPLIT',
        cashAmount: 0,
        accountAmount: 0,
      }).error
    ).toBeDefined();
  });

  test('settleAndCloseLoans supports CASH settlement', async () => {
    prisma.loan.findUnique.mockResolvedValueOnce({
      id: 'loan-1',
      loanNumber: 'LN-058',
      customerId: 'cust-1',
      type: 'WEEKLY',
      principal: 5000,
      totalCollection: 3500,
      customer: { id: 'cust-1', name: 'Sakthi' },
      dues: [
        { id: 'd1', dueNumber: 9, amount: 500, paidAmount: 0, status: 'PENDING' },
        { id: 'd2', dueNumber: 10, amount: 1000, paidAmount: 0, status: 'PENDING' },
      ],
    });
    prisma.payment.create.mockResolvedValue({});
    prisma.due.update.mockResolvedValue({});
    prisma.loan.update.mockResolvedValue({});

    const res = await loanService.settleAndCloseLoans({
      loanIds: ['loan-1'],
      paymentMethod: 'CASH',
    });

    expect(res.closedCount).toBe(1);
    expect(res.totalAmountSettled).toBe(1500);
    expect(res.totalCashSettled).toBe(1500);
    expect(res.totalAccountSettled).toBe(0);
    expect(prisma.payment.create).toHaveBeenCalledTimes(2);
    expect(prisma.payment.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({ dueId: 'd1', amount: 500, method: 'CASH', status: 'SUCCESS' }),
      })
    );
    expect(prisma.payment.create).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({ dueId: 'd2', amount: 1000, method: 'CASH', status: 'SUCCESS' }),
      })
    );
  });

  test('settleAndCloseLoans allocates SPLIT (1000 Cash + 500 Account) accurately across unpaid dues', async () => {
    prisma.loan.findUnique.mockResolvedValueOnce({
      id: 'loan-2',
      loanNumber: 'LN-059',
      customerId: 'cust-2',
      type: 'WEEKLY',
      principal: 5000,
      totalCollection: 3500,
      customer: { id: 'cust-2', name: 'Divakar' },
      dues: [
        { id: 'd1', dueNumber: 9, amount: 500, paidAmount: 0, status: 'MISSED' },
        { id: 'd2', dueNumber: 10, amount: 1000, paidAmount: 0, status: 'PENDING' },
      ],
    });
    prisma.payment.create.mockResolvedValue({});
    prisma.due.update.mockResolvedValue({});
    prisma.loan.update.mockResolvedValue({});

    const res = await loanService.settleAndCloseLoans({
      loanIds: ['loan-2'],
      paymentMethod: 'SPLIT',
      cashAmount: 1000,
      accountAmount: 500,
    });

    expect(res.closedCount).toBe(1);
    expect(res.totalAmountSettled).toBe(1500);
    expect(res.totalCashSettled).toBe(1000);
    expect(res.totalAccountSettled).toBe(500);

    // d1 (500) -> 500 CASH; d2 (1000) -> 500 CASH + 500 BANK_TRANSFER
    expect(prisma.payment.create).toHaveBeenCalledTimes(3);
    expect(prisma.payment.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({ dueId: 'd1', amount: 500, method: 'CASH' }),
      })
    );
    expect(prisma.payment.create).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({ dueId: 'd2', amount: 500, method: 'CASH' }),
      })
    );
    expect(prisma.payment.create).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        data: expect.objectContaining({ dueId: 'd2', amount: 500, method: 'BANK_TRANSFER' }),
      })
    );
    expect(prisma.loan.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'loan-2' },
        data: expect.objectContaining({ status: 'CLOSED', totalCollection: 5000 }),
      })
    );
  });
});
