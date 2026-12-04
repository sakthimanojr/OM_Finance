const prisma = require('../../config/database');
const ApiError = require('../../utils/apiError');
const { round2 } = require('../../utils/currencyFormatter');

let tableEnsured = false;
async function ensureDailyRecordsTable() {
  if (tableEnsured) return;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "daily_records" (
        "id" TEXT NOT NULL,
        "recordDate" DATE NOT NULL,
        "openingBalance" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "openingBalanceBag" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "openingBalanceBank" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "billIncome" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "billIncomeBag" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "billIncomeBank" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "otherIncome1Label" TEXT,
        "otherIncome1Amount" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "otherIncome2Label" TEXT,
        "otherIncome2Amount" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "expenses" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "expensesBag" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "expensesBank" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "expensesDetails" JSONB,
        "loansGivenCount" INTEGER NOT NULL DEFAULT 0,
        "loansGivenPrincipal" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "loansGivenPrincipalBag" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "loansGivenPrincipalBank" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "loansGivenIncome" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "loansGivenIncomeBag" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "loansGivenIncomeBank" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "loansGivenNetDisbursed" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "loansGivenNetDisbursedBag" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "loansGivenNetDisbursedBank" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "closingBalance" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "closingBalanceBag" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "closingBalanceBank" DECIMAL(15,2) NOT NULL DEFAULT 0,
        "notes" TEXT,
        "updatedBy" TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL,
        CONSTRAINT "daily_records_pkey" PRIMARY KEY ("id")
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "daily_records_recordDate_key" ON "daily_records"("recordDate");
    `);

    // Ensure columns exist on loans and daily_records if tables were created earlier
    await prisma.$executeRawUnsafe(`ALTER TABLE "loans" ADD COLUMN IF NOT EXISTS "disbursementMethod" TEXT NOT NULL DEFAULT 'CASH';`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "openingBalanceBag" DECIMAL(15,2) NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "openingBalanceBank" DECIMAL(15,2) NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "billIncomeBag" DECIMAL(15,2) NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "billIncomeBank" DECIMAL(15,2) NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "loansGivenPrincipalBag" DECIMAL(15,2) NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "loansGivenPrincipalBank" DECIMAL(15,2) NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "loansGivenIncomeBag" DECIMAL(15,2) NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "loansGivenIncomeBank" DECIMAL(15,2) NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "loansGivenNetDisbursedBag" DECIMAL(15,2) NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "loansGivenNetDisbursedBank" DECIMAL(15,2) NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "expensesBag" DECIMAL(15,2) NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "expensesBank" DECIMAL(15,2) NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "closingBalanceBag" DECIMAL(15,2) NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "closingBalanceBank" DECIMAL(15,2) NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "openingOverridden" BOOLEAN NOT NULL DEFAULT false;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "daily_records" ADD COLUMN IF NOT EXISTS "otherIncomeDetails" JSONB;`);

    tableEnsured = true;
  } catch (err) {
    console.error('ensureDailyRecordsTable failed:', err.message);
  }
}

function isBankPayment(method) {
  if (!method) return false;
  const m = String(method).toUpperCase();
  return m === 'BANK_TRANSFER' || m === 'UPI' || m === 'ONLINE' || m === 'GATEWAY' || m === 'GPAY' || m === 'PHONEPE';
}

/**
 * Normalizes a YYYY-MM-DD string into a start-of-day UTC Date.
 */
function parseDateOnly(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') {
    const today = new Date();
    const y = today.getFullYear();
    const m = String(today.getMonth() + 1).padStart(2, '0');
    const d = String(today.getDate()).padStart(2, '0');
    dateStr = `${y}-${m}-${d}`;
  }
  const parts = dateStr.split('-');
  if (parts.length !== 3) throw ApiError.badRequest('Invalid date format. Expected YYYY-MM-DD');
  const y = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10) - 1;
  const d = parseInt(parts[2], 10);

  const startOfDay = new Date(Date.UTC(y, m, d, 0, 0, 0, 0));
  const endOfDay = new Date(Date.UTC(y, m, d, 23, 59, 59, 999));
  return { dateStr, startOfDay, endOfDay };
}

/**
 * Formats a Date into YYYY-MM-DD using UTC components (matching parseDateOnly).
 */
function toUtcDateKey(dt) {
  const d = new Date(dt);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addUtcDays(dateObj, days) {
  return new Date(dateObj.getTime() + days * 86400000);
}

function normalizeChannel(ch) {
  const s = String(ch || '').toUpperCase();
  return s === 'ACCOUNT' || s === 'BANK' || s === 'BANK_TRANSFER' ? 'ACCOUNT' : 'BAG';
}

function normalizeLedgerEntries(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const label = item.label ? String(item.label).trim() : '';
    const amount = round2(Number(item.amount) || 0);
    const channel = normalizeChannel(item.channel);
    if (amount > 0 || label) {
      out.push({ label, amount, channel });
    }
  }
  return out;
}

function summarizeChannelEntries(entries) {
  let bag = 0;
  let bank = 0;
  for (const e of entries) {
    if (e.channel === 'ACCOUNT') bank += e.amount;
    else bag += e.amount;
  }
  bag = round2(bag);
  bank = round2(bank);
  return { bag, bank, total: round2(bag + bank) };
}

// Daybook Cash-in-Bag & Cash-in-Account tracking starts from 2026-12-01.
const ROLLOVER_MIN_DATE = new Date(Date.UTC(2026, 11, 1, 0, 0, 0, 0));

/**
 * Fetches daily record for a date along with live database stats (payments & loans),
 * automatically rolling forward yesterday's live closing balance (Bag, Account, Total)
 * into today's opening balance.
 */
async function getDailyRecord(queryDate) {
  await ensureDailyRecordsTable();
  const { dateStr, startOfDay, endOfDay } = parseDateOnly(queryDate);

  // 1. Find saved records up to target date to determine rollover anchor
  let allSavedInRange = [];
  let legacyPrevRecord = null;
  try {
    if (startOfDay >= ROLLOVER_MIN_DATE) {
      allSavedInRange = await prisma.dailyRecord.findMany({
        where: {
          recordDate: { gte: ROLLOVER_MIN_DATE, lte: endOfDay },
        },
        orderBy: { recordDate: 'asc' },
      });
    } else {
      allSavedInRange = await prisma.dailyRecord.findMany({
        where: { recordDate: { gte: startOfDay, lte: endOfDay } },
        orderBy: { recordDate: 'asc' },
      });
      legacyPrevRecord = await prisma.dailyRecord.findFirst({
        where: { recordDate: { lt: startOfDay } },
        orderBy: { recordDate: 'desc' },
      });
    }
  } catch (err) {
    console.warn('dailyRecord.findMany error:', err.message);
  }

  const savedByDate = new Map();
  for (const r of allSavedInRange) {
    savedByDate.set(toUtcDateKey(r.recordDate), r);
  }

  // Rollover begins at the earliest saved anchor record on/after 2026-12-01 (before or on target date).
  const anchorStart =
    startOfDay >= ROLLOVER_MIN_DATE && allSavedInRange.length > 0
      ? new Date(Date.UTC(
        allSavedInRange[0].recordDate.getUTCFullYear(),
        allSavedInRange[0].recordDate.getUTCMonth(),
        allSavedInRange[0].recordDate.getUTCDate(),
        0, 0, 0, 0
      ))
      : startOfDay;

  // 2. Fetch all SUCCESS payments in [anchorStart, endOfDay]
  let rangePayments = [];
  try {
    rangePayments = await prisma.payment.findMany({
      where: {
        status: 'SUCCESS',
        paidAt: { gte: anchorStart, lte: endOfDay },
      },
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        loan: { select: { id: true, loanNumber: true, type: true, borrowerName: true, borrowerPhone: true } },
        due: { select: { dueNumber: true } },
      },
      orderBy: { paidAt: 'asc' },
    });
  } catch (err) {
    console.warn('dailyRecord.getDailyRecord payments error:', err.message);
  }

  // 3. Fetch all loans disbursed in [anchorStart, endOfDay] strictly by loan startDate
  // (backdated loans entered today have an older startDate and must only appear on that startDate)
  let rangeLoans = [];
  try {
    rangeLoans = await prisma.loan.findMany({
      where: {
        startDate: { gte: anchorStart, lte: endOfDay },
      },
      include: {
        customer: { select: { id: true, name: true, phone: true } },
      },
      orderBy: { startDate: 'asc' },
    });
  } catch (err) {
    console.warn('dailyRecord.getDailyRecord loans error:', err.message);
  }

  // Fetch extra JSON/flag columns (openingOverridden, otherIncomeDetails) on saved records
  const overriddenDates = new Set();
  const otherIncomeDetailsByDate = new Map();
  try {
    const rawExtras = await prisma.$queryRawUnsafe(
      `SELECT "recordDate", "openingOverridden", "otherIncomeDetails" FROM "daily_records" WHERE "recordDate" >= $1 AND "recordDate" <= $2`,
      anchorStart,
      endOfDay
    );
    for (const row of rawExtras) {
      const k = toUtcDateKey(row.recordDate);
      if (row.openingOverridden === true) overriddenDates.add(k);
      if (Array.isArray(row.otherIncomeDetails)) {
        otherIncomeDetailsByDate.set(k, row.otherIncomeDetails);
      }
    }
  } catch (_) { }

  // Group payments by UTC date key
  const paymentsByDate = new Map();
  for (const p of rangePayments) {
    if (!p.paidAt) continue;
    const key = toUtcDateKey(p.paidAt);
    if (!paymentsByDate.has(key)) paymentsByDate.set(key, []);
    paymentsByDate.get(key).push(p);
  }

  // Bucket loans strictly by their disbursement startDate
  const loansByDate = new Map();
  for (const l of rangeLoans) {
    if (!l.startDate) continue;
    const key = toUtcDateKey(l.startDate);
    if (!loansByDate.has(key)) loansByDate.set(key, []);
    loansByDate.get(key).push(l);
  }

  function summarizeLiveDay(key) {
    const dayPayments = paymentsByDate.get(key) || [];
    let autoBillIncomeBag = 0;
    let autoBillIncomeBank = 0;
    const paymentsList = dayPayments.map((p) => {
      const isBank = isBankPayment(p.method);
      const amt = Number(p.amount);
      if (isBank) autoBillIncomeBank += amt;
      else autoBillIncomeBag += amt;
      return {
        id: p.id,
        amount: amt,
        method: p.method,
        channel: isBank ? 'ACCOUNT' : 'BAG',
        channelLabel: isBank ? 'Cash in Account (Bank / UPI)' : 'Cash in Bag (Hand)',
        customerName: p.loan?.borrowerName || p.customer?.name || 'Customer',
        customerPhone: p.loan?.borrowerPhone || p.customer?.phone || '',
        loanNumber: p.loan?.loanNumber || '',
        loanType: p.loan?.type || '',
        dueNumber: p.due?.dueNumber || null,
        paidAt: p.paidAt,
      };
    });
    autoBillIncomeBag = round2(autoBillIncomeBag);
    autoBillIncomeBank = round2(autoBillIncomeBank);
    const autoBillIncome = round2(autoBillIncomeBag + autoBillIncomeBank);

    const dayLoans = loansByDate.get(key) || [];
    let autoLoansGivenPrincipalBag = 0;
    let autoLoansGivenPrincipalBank = 0;
    let autoLoansGivenIncomeBag = 0;
    let autoLoansGivenIncomeBank = 0;
    let autoLoansGivenNetDisbursedBag = 0;
    let autoLoansGivenNetDisbursedBank = 0;

    const loansGivenList = dayLoans.map((l) => {
      const principal = Number(l.principal);
      const disbursedAmount = Number(l.disbursedAmount);
      const upfrontIncome = Math.max(0, round2(principal - disbursedAmount));
      const isBank = l.disbursementMethod && String(l.disbursementMethod).toUpperCase().includes('BANK');
      const method = isBank ? 'BANK' : 'CASH';
      if (isBank) {
        autoLoansGivenPrincipalBank += principal;
        autoLoansGivenIncomeBank += upfrontIncome;
        autoLoansGivenNetDisbursedBank += disbursedAmount;
      } else {
        autoLoansGivenPrincipalBag += principal;
        autoLoansGivenIncomeBag += upfrontIncome;
        autoLoansGivenNetDisbursedBag += disbursedAmount;
      }
      return {
        id: l.id,
        loanNumber: l.loanNumber,
        customerName: l.borrowerName || l.customer?.name || 'Customer',
        customerPhone: l.borrowerPhone || l.customer?.phone || '',
        type: l.type,
        principal,
        interestRate: Number(l.interestRate),
        agreementFee: Number(l.agreementFee),
        disbursedAmount,
        upfrontIncome,
        disbursementMethod: method,
        disbursementChannel: isBank ? 'ACCOUNT' : 'BAG',
        disbursementLabel: isBank ? 'Cash in Account (Bank)' : 'Cash in Bag (Hand)',
        startDate: l.startDate,
        createdAt: l.createdAt,
      };
    });

    autoLoansGivenPrincipalBag = round2(autoLoansGivenPrincipalBag);
    autoLoansGivenPrincipalBank = round2(autoLoansGivenPrincipalBank);
    autoLoansGivenIncomeBag = round2(autoLoansGivenIncomeBag);
    autoLoansGivenIncomeBank = round2(autoLoansGivenIncomeBank);
    autoLoansGivenNetDisbursedBag = round2(autoLoansGivenNetDisbursedBag);
    autoLoansGivenNetDisbursedBank = round2(autoLoansGivenNetDisbursedBank);

    return {
      paymentsList,
      autoBillIncomeBag,
      autoBillIncomeBank,
      autoBillIncome,
      loansGivenList,
      autoLoansGivenCount: loansGivenList.length,
      autoLoansGivenPrincipalBag,
      autoLoansGivenPrincipalBank,
      autoLoansGivenPrincipal: round2(autoLoansGivenPrincipalBag + autoLoansGivenPrincipalBank),
      autoLoansGivenIncomeBag,
      autoLoansGivenIncomeBank,
      autoLoansGivenIncome: round2(autoLoansGivenIncomeBag + autoLoansGivenIncomeBank),
      autoLoansGivenNetDisbursedBag,
      autoLoansGivenNetDisbursedBank,
      autoLoansGivenNetDisbursed: round2(autoLoansGivenNetDisbursedBag + autoLoansGivenNetDisbursedBank),
    };
  }

  // 4. Roll forward day-by-day from anchorStart to startOfDay
  let prevDayClosingBag = legacyPrevRecord
    ? Number(legacyPrevRecord.closingBalanceBag ?? legacyPrevRecord.closingBalance ?? 0)
    : 0;
  let prevDayClosingBank = legacyPrevRecord
    ? Number(legacyPrevRecord.closingBalanceBank ?? 0)
    : 0;
  let prevDayClosing = round2(prevDayClosingBag + prevDayClosingBank);

  let targetDayData = null;
  let cursor = new Date(anchorStart.getTime());
  let isFirstInChain = true;

  while (cursor <= startOfDay) {
    const key = toUtcDateKey(cursor);
    const saved = savedByDate.get(key) || null;
    const live = summarizeLiveDay(key);
    const hasPreviousDay = !isFirstInChain || !!legacyPrevRecord;

    let openingBag;
    let openingBank;
    if (isFirstInChain && !legacyPrevRecord) {
      openingBag = saved ? Number(saved.openingBalanceBag ?? saved.openingBalance ?? 0) : 0;
      openingBank = saved ? Number(saved.openingBalanceBank ?? 0) : 0;
    } else if (saved && overriddenDates.has(key)) {
      openingBag = Number(saved.openingBalanceBag ?? saved.openingBalance ?? 0);
      openingBank = Number(saved.openingBalanceBank ?? 0);
    } else {
      openingBag = prevDayClosingBag;
      openingBank = prevDayClosingBank;
    }
    const opening = round2(openingBag + openingBank);

    // Always use live payments & loans so subsequent transactions reflect immediately
    const billIncomeBag = live.autoBillIncomeBag;
    const billIncomeBank = live.autoBillIncomeBank;
    const billIncome = live.autoBillIncome;

    const otherIncome1Label = saved?.otherIncome1Label || '';
    const otherIncome1Amount = saved ? Number(saved.otherIncome1Amount) : 0;
    const otherIncome2Label = saved?.otherIncome2Label || '';
    const otherIncome2Amount = saved ? Number(saved.otherIncome2Amount) : 0;

    let otherIncomeDetails = normalizeLedgerEntries(otherIncomeDetailsByDate.get(key));
    let otherIncomeBag = otherIncome1Amount;
    let otherIncomeBank = otherIncome2Amount;
    if (otherIncomeDetails.length > 0) {
      const sums = summarizeChannelEntries(otherIncomeDetails);
      otherIncomeBag = sums.bag;
      otherIncomeBank = sums.bank;
    } else if (otherIncome1Amount > 0 || otherIncome1Label || otherIncome2Amount > 0 || otherIncome2Label) {
      otherIncomeDetails = [];
      if (otherIncome1Amount > 0 || otherIncome1Label) {
        otherIncomeDetails.push({ label: otherIncome1Label, amount: round2(otherIncome1Amount), channel: 'BAG' });
      }
      if (otherIncome2Amount > 0 || otherIncome2Label) {
        otherIncomeDetails.push({ label: otherIncome2Label, amount: round2(otherIncome2Amount), channel: 'ACCOUNT' });
      }
    }
    const otherIncomeTotal = round2(otherIncomeBag + otherIncomeBank);

    let expensesBag = saved ? Number(saved.expensesBag ?? saved.expenses ?? 0) : 0;
    let expensesBank = saved ? Number(saved.expensesBank ?? 0) : 0;
    let expensesDetails = normalizeLedgerEntries(saved?.expensesDetails);
    if (expensesDetails.length > 0) {
      const expSums = summarizeChannelEntries(expensesDetails);
      expensesBag = expSums.bag;
      expensesBank = expSums.bank;
    } else if (expensesBag > 0 || expensesBank > 0) {
      expensesDetails = [];
      if (expensesBag > 0) expensesDetails.push({ label: 'Cash Expense', amount: round2(expensesBag), channel: 'BAG' });
      if (expensesBank > 0) expensesDetails.push({ label: 'Account Expense', amount: round2(expensesBank), channel: 'ACCOUNT' });
    }
    const expenses = round2(expensesBag + expensesBank);

    const loansGivenCount = live.autoLoansGivenCount;
    const loansGivenPrincipalBag = live.autoLoansGivenPrincipalBag;
    const loansGivenPrincipalBank = live.autoLoansGivenPrincipalBank;
    const loansGivenPrincipal = live.autoLoansGivenPrincipal;
    const loansGivenIncomeBag = live.autoLoansGivenIncomeBag;
    const loansGivenIncomeBank = live.autoLoansGivenIncomeBank;
    const loansGivenIncome = live.autoLoansGivenIncome;
    const loansGivenNetDisbursedBag = live.autoLoansGivenNetDisbursedBag;
    const loansGivenNetDisbursedBank = live.autoLoansGivenNetDisbursedBank;
    const loansGivenNetDisbursed = live.autoLoansGivenNetDisbursed;

    const closingBalanceBag = round2(
      openingBag +
      billIncomeBag +
      loansGivenIncomeBag +
      otherIncomeBag -
      loansGivenPrincipalBag -
      expensesBag
    );
    const closingBalanceBank = round2(
      openingBank +
      billIncomeBank +
      loansGivenIncomeBank +
      otherIncomeBank -
      loansGivenPrincipalBank -
      expensesBank
    );
    const closingBalance = round2(closingBalanceBag + closingBalanceBank);

    if (key === dateStr) {
      targetDayData = {
        savedRecord: saved,
        hasPreviousDay,
        previousDayClosing: prevDayClosing,
        previousDayClosingBag: prevDayClosingBag,
        previousDayClosingBank: prevDayClosingBank,
        openingOverridden: overriddenDates.has(key),
        openingBalance: opening,
        openingBalanceBag: openingBag,
        openingBalanceBank: openingBank,
        billIncome,
        billIncomeBag,
        billIncomeBank,
        ...live,
        otherIncome1Label,
        otherIncome1Amount,
        otherIncome2Label,
        otherIncome2Amount,
        otherIncomeBag,
        otherIncomeBank,
        otherIncomeTotal,
        otherIncomeDetails,
        expenses,
        expensesBag,
        expensesBank,
        expensesDetails,
        loansGivenCount,
        loansGivenPrincipal,
        loansGivenPrincipalBag,
        loansGivenPrincipalBank,
        loansGivenIncome,
        loansGivenIncomeBag,
        loansGivenIncomeBank,
        loansGivenNetDisbursed,
        loansGivenNetDisbursedBag,
        loansGivenNetDisbursedBank,
        closingBalance,
        closingBalanceBag,
        closingBalanceBank,
      };
    }

    prevDayClosingBag = closingBalanceBag;
    prevDayClosingBank = closingBalanceBank;
    prevDayClosing = closingBalance;
    isFirstInChain = false;
    cursor = addUtcDays(cursor, 1);
  }

  const d = targetDayData;
  return {
    date: dateStr,
    isSaved: !!d.savedRecord,
    savedRecordId: d.savedRecord?.id || null,
    hasPreviousDay: d.hasPreviousDay,
    openingOverridden: d.openingOverridden,

    // Combined & Breakdown Opening
    openingBalance: d.openingBalance,
    openingBalanceBag: d.openingBalanceBag,
    openingBalanceBank: d.openingBalanceBank,
    previousDayClosing: d.previousDayClosing,
    previousDayClosingBag: d.previousDayClosingBag,
    previousDayClosingBank: d.previousDayClosingBank,

    // Combined & Breakdown Bill Income
    billIncome: d.billIncome,
    billIncomeBag: d.billIncomeBag,
    billIncomeBank: d.billIncomeBank,
    autoBillIncome: d.autoBillIncome,
    autoBillIncomeBag: d.autoBillIncomeBag,
    autoBillIncomeBank: d.autoBillIncomeBank,
    paymentsCount: d.paymentsList.length,
    paymentsList: d.paymentsList,

    // Other Incomes
    otherIncome1Label: d.otherIncome1Label,
    otherIncome1Amount: d.otherIncome1Amount,
    otherIncome2Label: d.otherIncome2Label,
    otherIncome2Amount: d.otherIncome2Amount,
    otherIncomeBag: d.otherIncomeBag,
    otherIncomeBank: d.otherIncomeBank,
    otherIncomeTotal: d.otherIncomeTotal,
    otherIncomeDetails: d.otherIncomeDetails,

    // Combined & Breakdown Expenses
    expenses: d.expenses,
    expensesBag: d.expensesBag,
    expensesBank: d.expensesBank,
    expensesDetails: d.expensesDetails,

    // Combined & Breakdown Loans Given
    loansGivenCount: d.loansGivenCount,
    loansGivenPrincipal: d.loansGivenPrincipal,
    loansGivenPrincipalBag: d.loansGivenPrincipalBag,
    loansGivenPrincipalBank: d.loansGivenPrincipalBank,
    loansGivenIncome: d.loansGivenIncome,
    loansGivenIncomeBag: d.loansGivenIncomeBag,
    loansGivenIncomeBank: d.loansGivenIncomeBank,
    loansGivenNetDisbursed: d.loansGivenNetDisbursed,
    loansGivenNetDisbursedBag: d.loansGivenNetDisbursedBag,
    loansGivenNetDisbursedBank: d.loansGivenNetDisbursedBank,
    loansGivenList: d.loansGivenList,

    // Combined & Breakdown Closing
    closingBalance: d.closingBalance,
    closingBalanceBag: d.closingBalanceBag,
    closingBalanceBank: d.closingBalanceBank,

    notes: d.savedRecord?.notes || '',
    updatedBy: d.savedRecord?.updatedBy || null,
    updatedAt: d.savedRecord?.updatedAt || null,
  };
}

/**
 * Saves (upserts) the daily record for a given date.
 */
async function saveDailyRecord(payload, adminUserId = null) {
  await ensureDailyRecordsTable();
  const { dateStr, startOfDay } = parseDateOnly(payload.date);
  const currentComputed = await getDailyRecord(dateStr);

  const openingBalanceBag = round2(Number(payload.openingBalanceBag) || 0);
  const openingBalanceBank = round2(Number(payload.openingBalanceBank) || 0);
  const openingBalance = round2(
    payload.openingBalance !== undefined
      ? Number(payload.openingBalance)
      : (openingBalanceBag + openingBalanceBank)
  );
  const isOpeningOverridden =
    payload.openingOverridden !== undefined
      ? Boolean(payload.openingOverridden)
      : currentComputed.hasPreviousDay &&
      (Math.abs(openingBalanceBag - currentComputed.previousDayClosingBag) > 0.01 ||
        Math.abs(openingBalanceBank - currentComputed.previousDayClosingBank) > 0.01);

  const billIncomeBag = round2(Number(payload.billIncomeBag) || 0);
  const billIncomeBank = round2(Number(payload.billIncomeBank) || 0);
  const billIncome = round2(
    payload.billIncome !== undefined
      ? Number(payload.billIncome)
      : (billIncomeBag + billIncomeBank)
  );

  let otherIncome1Label = payload.otherIncome1Label ? String(payload.otherIncome1Label).trim() : null;
  let otherIncome1Amount = round2(Number(payload.otherIncome1Amount) || 0);
  let otherIncome2Label = payload.otherIncome2Label ? String(payload.otherIncome2Label).trim() : null;
  let otherIncome2Amount = round2(Number(payload.otherIncome2Amount) || 0);

  let otherIncomeDetails = Array.isArray(payload.otherIncomeDetails)
    ? normalizeLedgerEntries(payload.otherIncomeDetails)
    : null;
  if (otherIncomeDetails !== null) {
    const incSums = summarizeChannelEntries(otherIncomeDetails);
    otherIncome1Amount = incSums.bag;
    otherIncome2Amount = incSums.bank;
    const bagLabels = otherIncomeDetails.filter((e) => e.channel === 'BAG' && e.label).map((e) => e.label);
    const bankLabels = otherIncomeDetails.filter((e) => e.channel === 'ACCOUNT' && e.label).map((e) => e.label);
    otherIncome1Label = bagLabels.join(', ') || null;
    otherIncome2Label = bankLabels.join(', ') || null;
  } else {
    otherIncomeDetails = [];
    if (otherIncome1Amount > 0 || otherIncome1Label) {
      otherIncomeDetails.push({ label: otherIncome1Label || '', amount: otherIncome1Amount, channel: 'BAG' });
    }
    if (otherIncome2Amount > 0 || otherIncome2Label) {
      otherIncomeDetails.push({ label: otherIncome2Label || '', amount: otherIncome2Amount, channel: 'ACCOUNT' });
    }
  }

  let expensesBag = round2(Number(payload.expensesBag) || 0);
  let expensesBank = round2(Number(payload.expensesBank) || 0);
  let expensesDetails = Array.isArray(payload.expensesDetails)
    ? normalizeLedgerEntries(payload.expensesDetails)
    : null;
  if (expensesDetails !== null) {
    const expSums = summarizeChannelEntries(expensesDetails);
    expensesBag = expSums.bag;
    expensesBank = expSums.bank;
  } else {
    expensesDetails = [];
    if (expensesBag > 0) expensesDetails.push({ label: 'Cash Expense', amount: expensesBag, channel: 'BAG' });
    if (expensesBank > 0) expensesDetails.push({ label: 'Account Expense', amount: expensesBank, channel: 'ACCOUNT' });
  }
  const expenses = round2(expensesBag + expensesBank);

  const loansGivenCount = parseInt(payload.loansGivenCount, 10) || 0;
  const loansGivenPrincipalBag = round2(Number(payload.loansGivenPrincipalBag) || 0);
  const loansGivenPrincipalBank = round2(Number(payload.loansGivenPrincipalBank) || 0);
  const loansGivenPrincipal = round2(
    payload.loansGivenPrincipal !== undefined
      ? Number(payload.loansGivenPrincipal)
      : (loansGivenPrincipalBag + loansGivenPrincipalBank)
  );

  const loansGivenIncomeBag = round2(Number(payload.loansGivenIncomeBag) || 0);
  const loansGivenIncomeBank = round2(Number(payload.loansGivenIncomeBank) || 0);
  const loansGivenIncome = round2(
    payload.loansGivenIncome !== undefined
      ? Number(payload.loansGivenIncome)
      : (loansGivenIncomeBag + loansGivenIncomeBank)
  );

  const loansGivenNetDisbursedBag = round2(
    payload.loansGivenNetDisbursedBag !== undefined
      ? Number(payload.loansGivenNetDisbursedBag)
      : (loansGivenPrincipalBag - loansGivenIncomeBag)
  );
  const loansGivenNetDisbursedBank = round2(
    payload.loansGivenNetDisbursedBank !== undefined
      ? Number(payload.loansGivenNetDisbursedBank)
      : (loansGivenPrincipalBank - loansGivenIncomeBank)
  );
  const loansGivenNetDisbursed = round2(loansGivenNetDisbursedBag + loansGivenNetDisbursedBank);

  const closingBalanceBag = round2(
    openingBalanceBag +
    billIncomeBag +
    loansGivenIncomeBag +
    otherIncome1Amount -
    loansGivenPrincipalBag -
    expensesBag
  );

  const closingBalanceBank = round2(
    openingBalanceBank +
    billIncomeBank +
    loansGivenIncomeBank +
    otherIncome2Amount -
    loansGivenPrincipalBank -
    expensesBank
  );

  const closingBalance = round2(closingBalanceBag + closingBalanceBank);

  const record = await prisma.dailyRecord.upsert({
    where: { recordDate: startOfDay },
    create: {
      recordDate: startOfDay,
      openingBalance,
      openingBalanceBag,
      openingBalanceBank,
      billIncome,
      billIncomeBag,
      billIncomeBank,
      otherIncome1Label,
      otherIncome1Amount,
      otherIncome2Label,
      otherIncome2Amount,
      expenses,
      expensesBag,
      expensesBank,
      expensesDetails,
      loansGivenCount,
      loansGivenPrincipal,
      loansGivenPrincipalBag,
      loansGivenPrincipalBank,
      loansGivenIncome,
      loansGivenIncomeBag,
      loansGivenIncomeBank,
      loansGivenNetDisbursed,
      loansGivenNetDisbursedBag,
      loansGivenNetDisbursedBank,
      closingBalance,
      closingBalanceBag,
      closingBalanceBank,
      notes: payload.notes || null,
      updatedBy: adminUserId,
    },
    update: {
      openingBalance,
      openingBalanceBag,
      openingBalanceBank,
      billIncome,
      billIncomeBag,
      billIncomeBank,
      otherIncome1Label,
      otherIncome1Amount,
      otherIncome2Label,
      otherIncome2Amount,
      expenses,
      expensesBag,
      expensesBank,
      expensesDetails,
      loansGivenCount,
      loansGivenPrincipal,
      loansGivenPrincipalBag,
      loansGivenPrincipalBank,
      loansGivenIncome,
      loansGivenIncomeBag,
      loansGivenIncomeBank,
      loansGivenNetDisbursed,
      loansGivenNetDisbursedBag,
      loansGivenNetDisbursedBank,
      closingBalance,
      closingBalanceBag,
      closingBalanceBank,
      notes: payload.notes || null,
      updatedBy: adminUserId,
      updatedAt: new Date(),
    },
  });

  await prisma.$executeRawUnsafe(
    `UPDATE "daily_records" SET "openingOverridden" = $1, "otherIncomeDetails" = $2::jsonb WHERE "recordDate" = $3`,
    isOpeningOverridden,
    JSON.stringify(otherIncomeDetails),
    startOfDay
  );

  return {
    record,
    closingBalance,
    closingBalanceBag,
    closingBalanceBank,
    otherIncomeBag: otherIncome1Amount,
    otherIncomeBank: otherIncome2Amount,
    otherIncomeDetails,
    expensesDetails,
    openingOverridden: isOpeningOverridden,
    message: `Daily record for ${dateStr} saved successfully`,
  };
}

module.exports = {
  getDailyRecord,
  saveDailyRecord,
};
