jest.mock('../../src/config/database', () => require('../mocks/prismaMock'));

const prisma = require('../../src/config/database');
const loanService = require('../../src/modules/loan/loan.service');
const { encrypt } = require('../../src/utils/encryption');

describe('Loan Profile Details & Decryption', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('getLoanById decrypts borrower KYC fields, strips encrypted blobs, and preserves borrower override', async () => {
    prisma.loan.findUnique.mockResolvedValueOnce({
      id: 'loan-1',
      customerId: 'cust-1',
      loanNumber: 'LN-058',
      borrowerName: 'Sakthi Loan Name',
      borrowerPhone: '8015810364',
      type: 'WEEKLY',
      principal: 5000,
      interestRate: 10,
      agreementFee: 0,
      disbursedAmount: 4500,
      totalCollection: 1500,
      startDate: new Date('2026-12-01T00:00:00.000Z'),
      status: 'ACTIVE',
      disbursementMethod: 'CASH',
      customer: {
        id: 'cust-1',
        name: 'Orig Name',
        phone: '9999999999',
        email: 'sakthi@example.com',
        fatherName: 'Murugan',
        address: '12 Main Rd, Chennai',
        aadhaarLast4: '9012',
        aadhaarEncrypted: encrypt('123456789012'),
        panEncrypted: encrypt('ABCDE1234F'),
        occupation: 'Shopkeeper',
        monthlyIncome: 25000,
        guarantorName: 'Divakar',
        guarantorPhone: '8015810397',
        emergencyContact: '9080659626',
      },
      dues: [
        {
          id: 'due-1',
          dueNumber: 1,
          dueDate: new Date('2026-12-08T00:00:00.000Z'),
          amount: 1500,
          paidAmount: 1500,
          status: 'PAID',
          payments: [
            { id: 'p1', amount: 1000, method: 'CASH', status: 'SUCCESS' },
            { id: 'p2', amount: 500, method: 'BANK_TRANSFER', status: 'SUCCESS' },
          ],
        },
        {
          id: 'due-2',
          dueNumber: 2,
          dueDate: new Date('2099-12-15T00:00:00.000Z'),
          amount: 1500,
          paidAmount: 0,
          status: 'PENDING',
          payments: [],
        },
      ],
    });
    prisma.loan.update.mockResolvedValue({});

    const loan = await loanService.getLoanById('loan-1');

    expect(loan.customer.name).toBe('Sakthi Loan Name');
    expect(loan.customer.phone).toBe('8015810364');
    expect(loan.customer.fatherName).toBe('Murugan');
    expect(loan.customer.address).toBe('12 Main Rd, Chennai');
    expect(loan.customer.aadhaar).toBe('123456789012');
    expect(loan.customer.pan).toBe('ABCDE1234F');
    expect(loan.customer.guarantorName).toBe('Divakar');
    expect(loan.customer.guarantorPhone).toBe('8015810397');
    expect(loan.customer.aadhaarEncrypted).toBeUndefined();
    expect(loan.customer.panEncrypted).toBeUndefined();
    expect(loan.dues[0].payments).toHaveLength(2);
  });

  test('getLoanById dynamically heals past-due PENDING dues to MISSED and updates loan status to OVERDUE', async () => {
    const yesterday = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const nextWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    prisma.loan.findUnique.mockResolvedValueOnce({
      id: 'loan-heal-1',
      customerId: 'cust-1',
      loanNumber: 'LN-101',
      type: 'WEEKLY',
      principal: 10000,
      interestRate: 10,
      agreementFee: 0,
      disbursedAmount: 9000,
      totalCollection: 0,
      startDate: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000),
      status: 'ACTIVE',
      customer: { id: 'cust-1', name: 'Test', phone: '9999999999' },
      dues: [
        { id: 'd1', dueNumber: 1, dueDate: yesterday, amount: 1000, paidAmount: 0, status: 'MISSED', payments: [] },
        { id: 'd2', dueNumber: 2, dueDate: yesterday, amount: 1000, paidAmount: 0, status: 'PENDING', payments: [] },
        { id: 'd3', dueNumber: 3, dueDate: nextWeek, amount: 1000, paidAmount: 0, status: 'PENDING', payments: [] },
      ],
    });
    prisma.due.updateMany.mockResolvedValue({ count: 1 });
    prisma.loan.update.mockResolvedValue({});

    const loan = await loanService.getLoanById('loan-heal-1');

    expect(loan.dues[1].status).toBe('MISSED');
    expect(loan.dues[2].status).toBe('PENDING');
    expect(loan.status).toBe('OVERDUE');
    expect(prisma.due.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['d2'] } },
      data: { status: 'MISSED' },
    });
  });
});
