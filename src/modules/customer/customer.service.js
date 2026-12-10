const bcrypt = require('bcryptjs');
const prisma = require('../../config/database');
const ApiError = require('../../utils/apiError');
const { encrypt, decrypt, maskAadhaar } = require('../../utils/encryption');

function safeDecrypt(val) {
  if (!val) return null;
  try {
    return decrypt(val);
  } catch (_) {
    return null;
  }
}

async function createCustomer(payload) {
  const existingUser = await prisma.user.findUnique({ where: { phone: payload.phone } });
  if (existingUser) throw ApiError.conflict('A user with this phone number already exists');

  const rawPassword = (payload.password && String(payload.password).trim().length > 0)
    ? String(payload.password).trim()
    : payload.phone;
  const passwordHash = await bcrypt.hash(rawPassword, 10);

  const result = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        role: 'CUSTOMER',
        phone: payload.phone,
        email: payload.email || null,
        passwordHash,
        isActive: true,
      },
    });

    const customer = await tx.customer.create({
      data: {
        userId: user.id,
        name: payload.name,
        fatherName: payload.fatherName || null,
        phone: payload.phone,
        email: payload.email || null,
        address: payload.address || null,
        aadhaarLast4: payload.aadhaar ? maskAadhaar(payload.aadhaar) : null,
        aadhaarEncrypted: payload.aadhaar ? encrypt(payload.aadhaar) : null,
        panEncrypted: payload.pan ? encrypt(payload.pan) : null,
        occupation: payload.occupation || null,
        monthlyIncome: payload.monthlyIncome || null,
        guarantorName: payload.guarantorName || null,
        guarantorPhone: payload.guarantorPhone || null,
        emergencyContact: payload.emergencyContact || null,
        status: 'ACTIVE',
      },
    });

    return customer;
  });

  return sanitizeCustomer(result);
}

function sanitizeCustomer(customer) {
  const { aadhaarEncrypted, panEncrypted, loans, ...rest } = customer;
  const loansList = Array.isArray(loans) ? loans : [];

  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  // Dynamically correct loan statuses based on real dues
  const correctedLoans = loansList.map((loan) => {
    if (['CLOSED', 'COMPLETED'].includes(loan.status)) return loan;
    const dues = Array.isArray(loan.dues) ? loan.dues : [];
    if (dues.length === 0) return loan;

    const isHighValue = loan.type === 'HIGH_VALUE';
    const hasOverdueDues = isHighValue
      ? dues.some((d) => d.status === 'MISSED')
      : dues.some(
          (d) => d.status === 'MISSED' || (d.status === 'PENDING' && new Date(d.dueDate) < startOfDay)
        );
    const allPaid = !isHighValue && dues.every((d) => d.status === 'PAID');

    let correctedStatus = loan.status;
    if (allPaid) {
      correctedStatus = 'COMPLETED';
    } else if (hasOverdueDues) {
      correctedStatus = 'OVERDUE';
    } else {
      correctedStatus = 'ACTIVE';
    }

    if (correctedStatus !== loan.status) {
      prisma.loan.update({ where: { id: loan.id }, data: { status: correctedStatus } }).catch(() => {});
    }

    return { ...loan, status: correctedStatus };
  });

  const activeLoan = correctedLoans.find((l) => l.status === 'ACTIVE' || l.status === 'OVERDUE');
  const latestLoan = activeLoan || correctedLoans[0] || null;

  let effectiveStatus = rest.status || 'ACTIVE';
  if (correctedLoans.length > 0) {
    if (activeLoan) {
      effectiveStatus = activeLoan.status === 'OVERDUE' ? 'OVERDUE' : 'ACTIVE';
    } else {
      effectiveStatus = 'CLOSED';
    }
  }

  return {
    ...rest,
    status: effectiveStatus,
    pan: panEncrypted ? safeDecrypt(panEncrypted) : null,
    aadhaar: aadhaarEncrypted ? safeDecrypt(aadhaarEncrypted) : null,
    loans: correctedLoans,
    loanId: latestLoan?.id || null,
    activeLoanId: activeLoan?.id || null,
    loanNumber: latestLoan?.loanNumber || null,
    activeLoanNumber: activeLoan?.loanNumber || null,
    loanStatus: latestLoan?.status || null,
    loanType: latestLoan?.type || null,
    loanStartDate: latestLoan?.startDate || null,
    loanCreatedAt: latestLoan?.createdAt || null,
  };
}

async function getCustomerByUserId(userId) {
  const customer = await prisma.customer.findUnique({
    where: { userId },
    include: {
      documents: true,
      loans: {
        include: { dues: { select: { id: true, status: true, dueDate: true } } },
        orderBy: { createdAt: 'desc' },
      },
    },
  });
  if (!customer) throw ApiError.notFound('Customer profile not found');
  return sanitizeCustomer(customer);
}

async function getCustomerById(id) {
  const customer = await prisma.customer.findUnique({
    where: { id },
    include: {
      documents: true,
      loans: {
        include: { dues: { select: { id: true, status: true, dueDate: true } } },
        orderBy: { createdAt: 'desc' },
      },
    },
  });
  if (!customer) throw ApiError.notFound('Customer not found');
  return sanitizeCustomer(customer);
}

async function listCustomers({ search, status, page, limit }) {
  page = parseInt(page, 10) || 1;
  limit = parseInt(limit, 10) || 500;
  const where = {};

  if (search) {
    where.OR = [
      { loanNumber: { contains: search, mode: 'insensitive' } },
      { borrowerName: { contains: search, mode: 'insensitive' } },
      { borrowerPhone: { contains: search } },
      { customer: { name: { contains: search, mode: 'insensitive' } } },
      { customer: { phone: { contains: search } } },
      { customer: { email: { contains: search, mode: 'insensitive' } } },
    ];
  }

  // Fetch every loan individually so each loan appears as its own entry
  // regardless of shared phone numbers or customer names.
  const loans = await prisma.loan.findMany({
    where,
    include: {
      customer: true,
      dues: {
        select: {
          id: true,
          status: true,
          dueDate: true,
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  const mapped = [];
  for (const loan of loans) {
    if (!loan.customer) continue;

    // Self-heal loan status dynamically from dues
    let correctedStatus = loan.status;
    if (!['CLOSED', 'COMPLETED'].includes(loan.status) && Array.isArray(loan.dues) && loan.dues.length > 0) {
      const isHighValue = loan.type === 'HIGH_VALUE';
      const hasOverdueDues = isHighValue
        ? loan.dues.some((d) => d.status === 'MISSED')
        : loan.dues.some(
            (d) => d.status === 'MISSED' || (d.status === 'PENDING' && new Date(d.dueDate) < startOfDay)
          );
      const allPaid = !isHighValue && loan.dues.every((d) => d.status === 'PAID');
      if (allPaid) {
        correctedStatus = 'COMPLETED';
      } else if (hasOverdueDues) {
        correctedStatus = 'OVERDUE';
      } else {
        correctedStatus = 'ACTIVE';
      }
      if (correctedStatus !== loan.status) {
        prisma.loan.update({ where: { id: loan.id }, data: { status: correctedStatus } }).catch(() => {});
      }
    }

    const isClosed = ['CLOSED', 'COMPLETED'].includes(correctedStatus);
    const effectiveStatus = isClosed
      ? 'CLOSED'
      : (correctedStatus === 'OVERDUE' ? 'OVERDUE' : 'ACTIVE');

    // Apply status filter after self-healing
    if (status) {
      const s = status.toUpperCase();
      if (s === 'ACTIVE' && isClosed) continue;
      if (s === 'CLOSED' && !isClosed) continue;
      if (s !== 'ACTIVE' && s !== 'CLOSED' && correctedStatus !== s && effectiveStatus !== s) continue;
    }

    const { aadhaarEncrypted, panEncrypted, ...custRest } = loan.customer;
    mapped.push({
      ...custRest,
      name: loan.borrowerName || custRest.name,
      phone: loan.borrowerPhone || custRest.phone,
      status: effectiveStatus,
      pan: panEncrypted ? decrypt(panEncrypted) : null,
      loans: [
        {
          id: loan.id,
          loanNumber: loan.loanNumber,
          status: correctedStatus,
          type: loan.type,
          principal: loan.principal,
          disbursedAmount: loan.disbursedAmount,
          totalCollection: loan.totalCollection,
          startDate: loan.startDate,
          createdAt: loan.createdAt,
          dues: loan.dues,
        },
      ],
      loanId: loan.id,
      activeLoanId: isClosed ? null : loan.id,
      loanNumber: loan.loanNumber || null,
      activeLoanNumber: isClosed ? null : (loan.loanNumber || null),
      loanStatus: correctedStatus,
      loanType: loan.type,
      loanStartDate: loan.startDate,
      loanCreatedAt: loan.createdAt,
    });
  }

  // Sort numerically by loan number (e.g. LN-001 < LN-099 < LN-100)
  mapped.sort((a, b) => {
    const numA = a.loanNumber ? parseInt(a.loanNumber.replace(/\D/g, ''), 10) : Infinity;
    const numB = b.loanNumber ? parseInt(b.loanNumber.replace(/\D/g, ''), 10) : Infinity;
    if (numA !== numB) return numA - numB;
    return (a.loanNumber || '').localeCompare(b.loanNumber || '');
  });

  const total = mapped.length;
  const startIdx = (page - 1) * limit;
  const paginated = mapped.slice(startIdx, startIdx + limit);

  return {
    items: paginated,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit) || 1,
  };
}

async function updateCustomer(id, payload) {
  const existing = await prisma.customer.findUnique({ where: { id } });
  if (!existing) throw ApiError.notFound('Customer not found');

  const {
    password,
    phone,
    email,
    name,
    fatherName,
    address,
    aadhaar,
    pan,
    occupation,
    monthlyIncome,
    guarantorName,
    guarantorPhone,
    emergencyContact,
    status,
  } = payload;

  // If phone is changed, verify uniqueness
  if (phone && phone !== existing.phone) {
    const phoneExists = await prisma.user.findFirst({
      where: {
        phone,
        id: { not: existing.userId },
      },
    });
    if (phoneExists) {
      throw ApiError.conflict('A user with this phone number already exists');
    }
  }

  // If email is changed, verify uniqueness
  if (email && email !== existing.email) {
    const emailExists = await prisma.user.findFirst({
      where: {
        email,
        id: { not: existing.userId },
      },
    });
    if (emailExists) {
      throw ApiError.conflict('A user with this email address already exists');
    }
  }

  const result = await prisma.$transaction(async (tx) => {
    // 1. Sync User updates (password, phone, email, status)
    const userUpdateData = {};
    if (password && String(password).trim().length > 0) {
      userUpdateData.passwordHash = await bcrypt.hash(String(password).trim(), 10);
    }
    if (phone && phone !== existing.phone) {
      userUpdateData.phone = phone;
    }
    if (email !== undefined) {
      userUpdateData.email = email || null;
    }
    if (status !== undefined) {
      userUpdateData.isActive = status === 'ACTIVE';
    }

    if (Object.keys(userUpdateData).length > 0) {
      await tx.user.update({
        where: { id: existing.userId },
        data: userUpdateData,
      });
    }

    // 2. Prepare customer record updates
    const customerData = {};
    if (name !== undefined) customerData.name = name;
    if (fatherName !== undefined) customerData.fatherName = fatherName || null;
    if (phone !== undefined) customerData.phone = phone;
    if (email !== undefined) customerData.email = email || null;
    if (address !== undefined) customerData.address = address || null;
    if (occupation !== undefined) customerData.occupation = occupation || null;
    if (monthlyIncome !== undefined) customerData.monthlyIncome = monthlyIncome || null;
    if (guarantorName !== undefined) customerData.guarantorName = guarantorName || null;
    if (guarantorPhone !== undefined) customerData.guarantorPhone = guarantorPhone || null;
    if (emergencyContact !== undefined) customerData.emergencyContact = emergencyContact || null;
    if (status !== undefined) customerData.status = status;
    if (aadhaar !== undefined) {
      customerData.aadhaarLast4 = aadhaar ? maskAadhaar(aadhaar) : null;
      customerData.aadhaarEncrypted = aadhaar ? encrypt(aadhaar) : null;
    }
    if (pan !== undefined) {
      customerData.panEncrypted = pan ? encrypt(pan) : null;
    }

    const updated = await tx.customer.update({
      where: { id },
      data: customerData,
    });

    return updated;
  });

  return sanitizeCustomer(result);
}

const path = require('path');
const { uploadBuffer } = require('../../config/cloudinary');

const CLOUDINARY_FOLDERS = {
  AADHAAR: 'om-finance/documents/aadhaar',
  PAN: 'om-finance/documents/pan',
  AGREEMENT: 'om-finance/documents/agreement',
  OTHER: 'om-finance/documents/other',
};

async function addDocument(customerId, type, buffer, originalname) {
  const customer = await prisma.customer.findUnique({ where: { id: customerId } });
  if (!customer) throw ApiError.notFound('Customer not found');

  const docType = (type || 'OTHER').toUpperCase();
  const folder = CLOUDINARY_FOLDERS[docType] || CLOUDINARY_FOLDERS.OTHER;
  const ext = path.extname(originalname || '');
  const filename = `${customerId}-${Date.now()}${ext}`;

  const result = await uploadBuffer(buffer, folder, filename);
  if (!result) throw ApiError.internal('File upload failed — Cloudinary not configured');

  return prisma.document.create({
    data: {
      customerId,
      type: docType,
      fileUrl: result.url,
      cloudinaryPublicId: result.publicId,
    },
  });
}

async function getLoanHistory(customerId) {
  return prisma.loan.findMany({
    where: { customerId },
    include: { dues: { orderBy: { dueNumber: 'asc' } } },
    orderBy: { createdAt: 'desc' },
  });
}

async function deleteCustomer(id) {
  const customer = await prisma.customer.findUnique({
    where: { id },
    include: {
      loans: { select: { id: true, loanNumber: true, dues: { select: { id: true } } } },
      payments: { select: { id: true } },
    },
  });
  if (!customer) throw ApiError.notFound('Customer not found');

  return prisma.$transaction(async (tx) => {
    const loanIds = customer.loans.map((l) => l.id);
    const loanNumbers = customer.loans.map((l) => l.loanNumber).filter(Boolean);
    const dueIds = customer.loans.flatMap((l) => l.dues.map((d) => d.id));

    // 1. Delete closed loans for this customer, their loans, or their loanNumbers
    await tx.closedLoan.deleteMany({
      where: {
        OR: [
          { customerId: id },
          ...(loanIds.length > 0 ? [{ loanId: { in: loanIds } }] : []),
          ...(loanNumbers.length > 0 ? [{ loanNumber: { in: loanNumbers } }] : []),
        ],
      },
    });

    // 2. Find ALL payments for customer, loans, or dues
    const allPayments = await tx.payment.findMany({
      where: {
        OR: [
          { customerId: id },
          ...(loanIds.length > 0 ? [{ loanId: { in: loanIds } }] : []),
          ...(dueIds.length > 0 ? [{ dueId: { in: dueIds } }] : []),
        ],
      },
      select: { id: true },
    });
    const paymentIds = Array.from(new Set([
      ...customer.payments.map((p) => p.id),
      ...allPayments.map((p) => p.id),
    ]));

    // 3. Delete receipts for all those payments
    if (paymentIds.length > 0) {
      await tx.receipt.deleteMany({ where: { paymentId: { in: paymentIds } } });
      await tx.payment.deleteMany({ where: { id: { in: paymentIds } } });
    }

    // 4. Delete dues for all loans
    if (loanIds.length > 0) {
      await tx.due.deleteMany({ where: { loanId: { in: loanIds } } });
    }

    // 5. Delete loans
    if (loanIds.length > 0) {
      await tx.loan.deleteMany({ where: { id: { in: loanIds } } });
    }

    // 6. Delete chit memberships if any
    await tx.chitMember.deleteMany({ where: { customerId: id } });

    // 7. Delete documents
    await tx.document.deleteMany({ where: { customerId: id } });

    // 8. Delete notifications
    await tx.notification.deleteMany({ where: { customerId: id } });

    // 9. Delete the customer record
    await tx.customer.delete({ where: { id } });

    // 10. Delete the associated user account if exists
    if (customer.userId) {
      await tx.user.delete({ where: { id: customer.userId } });
    }

    return { message: 'Customer and all associated records deleted successfully' };
  });
}

module.exports = {
  createCustomer,
  getCustomerById,
  getCustomerByUserId,
  listCustomers,
  updateCustomer,
  addDocument,
  getLoanHistory,
  deleteCustomer,
};
