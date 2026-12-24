/**
 * O&M billing arithmetic, one plant at a time. Pure functions: no database, no Express.
 *
 * These rules are the client's own (O&M BILLING & PAYMENT TRACKER.xlsx and the "Revised" dashboards,
 * STP-120_Single_Plant_Dashboard_Revised.html / Municipal_Operations_9_Plant_Dashboard_Revised.html) and must stay identical:
 *   - Total deduction = statutory + SD + penalty + withhold + other          (Excel: N + O + P + Q)
 *   - Net payable     = total − total deduction + withhold released          (Excel: T = M − R + S)
 *   - Certified       = net payable − short certified                        (Excel: U, V)
 *   - ONE running balance per plant: every bill adds its net payable, every payment subtracts its amount
 *       Balance Before Refundable = Σ net payable − Σ paid                   (Excel: Y)
 *       SD/Retain Refundable      = Σ SD/Retain deduction (5%)               (Excel: AA, which adds column O)
 *       Withhold Refundable       = Σ (withhold − withhold released)         (Excel: AB)
 *       Balance After Refundable  = the three added                          (Excel: AC)
 *   - Payments are lump sums on the account, never tied to one bill. For AGING only, receipts are applied to the
 *     oldest bills first, against the CERTIFIED amount of each bill.
 *   - Aging is measured at the END of the selected period, not today.
 *   - "Not submitted" = every service month from the first bill to the period end that has no bill,
 *     valued at the latest bill (before GST + GST)
 */
import { addMonths, diffDays, monthEnd, type ISODate } from '../../lib/dates';

/* ------------------------------------------------------------------ input rows */

export type OmCategory = 'O&M' | 'PV' | 'SD-CLAIM';

export interface CalcBill {
  id: string;
  plantId: string;
  category: OmCategory;
  /** YYYY-MM of serviceFrom. */
  serviceMonth: string;
  serviceFrom: ISODate;
  serviceTo: ISODate;
  submissionDate: ISODate;
  dueDate: ISODate;
  fixedCharge: number;
  variableCharge: number;
  beforeGst: number;
  gstRate: number; // 0.18
  gstAmount: number;
  totalAmount: number;
  penaltyDeduction: number;
  sdDeduction: number;
  withholdDeduction: number;
  withholdReleased: number;
  statutoryDeduction: number;
  otherDeduction: number;
  /** Worked out by computePlant (net payable − certified); whatever is stored is ignored. */
  shortCertified: number;
  /** What the client certified; null = not certified yet. */
  certifiedAmount: number | null;
  notes: string | null;
}

export interface CalcPayment {
  id: string;
  plantId: string;
  category: OmCategory;
  paymentDate: ISODate;
  amount: number;
  reference: string | null;
  notes: string | null;
}

/* ------------------------------------------------------------------ output */

export interface PlantTotals {
  /** Selected period card */
  period: {
    totalBilled: number;
    gstAmount: number;
    certified: number;
    netPayable: number;
    received: number;
    openingBalance: number;
    closingBalance: number;
    billCount: number;
    receiptCount: number;
  };
  /** Up-to-date card */
  upToDate: {
    totalBilled: number;
    gstAmount: number;
    received: number;
    netPayable: number;
    balanceBeforeRefundable: number;
    /** Refundable amount pending with the client (Σ SD/Retain deduction). */
    refundableHeld: number;
    withholdHeld: number;
    balance: number;
    billCount: number;
    receiptCount: number;
    /** First day of the first bill's service period. */
    from: ISODate | null;
    firstSubmission: ISODate | null;
  };
  aging: {
    due: number;
    notDue: number;
    notSubmitted: number;
    overdue_0_90: number;
    overdue_91_180: number;
    overdue_181_270: number;
    overdue_271_365: number;
    overdue_beyond_365: number;
  };
  gstRates: number[]; // percent, e.g. [18]
}

/** One row of the ACCOUNT LEDGER worksheet (28 columns incl. the spacer). Bill-only fields are null on payment rows. */
export interface LedgerRow {
  id: string;
  kind: 'bill' | 'payment';
  /** Submission date (bill) or client payment date (payment): what the period filter looks at. */
  date: ISODate;
  entry: 'Billing' | 'Payment';
  category: OmCategory;
  submission: ISODate | null;
  month: ISODate | null;
  from: ISODate | null;
  to: ISODate | null;
  fixed: number | null;
  variable: number | null;
  before: number | null;
  rate: number | null;
  gst: number | null;
  afterGst: number | null;
  statutory: number | null;
  sd: number | null;
  penalty: number | null;
  withhold: number | null;
  /** Statutory + SD + Penalty + Withhold + Other (withhold released not netted: it has its own column). */
  deductions: number | null;
  released: number | null;
  net: number | null;
  certified: number | null;
  short: number | null;
  paid: number | null;
  paymentDate: ISODate | null;
  /** Running figures after this row. */
  balance: number;
  retention: number;
  hold: number;
  after: number;
}

/** BILLING REGISTER worksheet (13 columns): the bill side, with a running total of the amount after GST. */
export interface BillingRegisterRow {
  id: string;
  date: ISODate;
  entry: 'Billing';
  category: OmCategory;
  submission: ISODate;
  month: ISODate;
  from: ISODate;
  to: ISODate;
  fixed: number;
  variable: number;
  before: number;
  rate: number;
  gst: number;
  afterGst: number;
  balance: number;
}

/** PAYMENTS REGISTER worksheet (4 columns). */
export interface PaymentRegisterRow {
  id: string;
  date: ISODate;
  entry: 'Payment';
  paymentDate: ISODate;
  paid: number;
  total: number;
}

export interface BillRow extends CalcBill {
  /** 1-based position among this plant's bills (oldest first). */
  serial: number;
  /** Net payable = total − total deductions + withhold released. */
  netPayable: number;
}

export interface PaymentRow extends CalcPayment {
  serial: number;
}

export interface OutstandingRow {
  billId: string;
  serial: number;
  serviceMonth: string;
  submissionDate: ISODate;
  dueDate: ISODate;
  certifiedAmount: number | null;
  outstanding: number;
  /** Days past the due date at the period end; negative = not yet due. */
  daysOverdue: number;
}

export interface UnbilledRow {
  month: string; // YYYY-MM
  from: ISODate;
  to: ISODate;
  beforeGst: number;
  gstAmount: number;
  total: number;
}

export interface PlantBillingResult {
  totals: PlantTotals;
  /** Everything up to the period end, oldest first; the screen hides rows before the period start. */
  ledger: LedgerRow[];
  billingRegister: BillingRegisterRow[];
  paymentRegister: PaymentRegisterRow[];
  bills: BillRow[];
  payments: PaymentRow[];
  /** Every bill with an open amount, with its age. The caller filters by aging block. */
  outstanding: OutstandingRow[];
  unbilled: UnbilledRow[];
}

/* ------------------------------------------------------------------ helpers */

const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);

/** Statutory + SD + penalty + withhold + other: the "Total Deduction Amount" column. */
export const totalDeduction = (b: CalcBill) =>
  b.statutoryDeduction + b.sdDeduction + b.penaltyDeduction + b.withholdDeduction + b.otherDeduction;
export const netPayable = (b: CalcBill) => b.totalAmount - totalDeduction(b) + b.withholdReleased;
/** Net payable the client did not certify; nothing is short until the client has certified the bill. */
export const shortCertifiedOf = (b: CalcBill) =>
  b.certifiedAmount === null ? 0 : Math.round((netPayable(b) - b.certifiedAmount) * 100) / 100;

export function emptyAging(): PlantTotals['aging'] {
  return {
    due: 0,
    notDue: 0,
    notSubmitted: 0,
    overdue_0_90: 0,
    overdue_91_180: 0,
    overdue_181_270: 0,
    overdue_271_365: 0,
    overdue_beyond_365: 0,
  };
}

/* ------------------------------------------------------------------ one plant */

/**
 * @param allBills     every bill of the plant
 * @param allPayments  every payment of the plant
 * @param from         period start (inclusive); undefined = no opening balance
 * @param to           period end (inclusive); also the date aging is measured at
 */
export function computePlant(
  allBills: CalcBill[],
  allPayments: CalcPayment[],
  from: ISODate | undefined,
  to: ISODate,
): PlantBillingResult {
  const byDate = <T>(key: (x: T) => string) => (a: T, b: T) => key(a).localeCompare(key(b));
  const bills = allBills.map((b) => ({ ...b, shortCertified: shortCertifiedOf(b) }));
  const billsToDate = bills.filter((b) => b.submissionDate <= to).sort(byDate((b) => b.submissionDate));
  const paymentsToDate = allPayments.filter((p) => p.paymentDate <= to).sort(byDate((p) => p.paymentDate));
  const periodBills = billsToDate.filter((b) => !from || b.submissionDate >= from);
  const periodPayments = paymentsToDate.filter((p) => !from || p.paymentDate >= from);

  /* ---- selected period */
  const pDebit = sum(periodBills, netPayable);
  const pCredit = sum(periodPayments, (p) => p.amount);
  const openingBalance = from
    ? sum(
        billsToDate.filter((b) => b.submissionDate < from),
        netPayable,
      ) - sum(
        paymentsToDate.filter((p) => p.paymentDate < from),
        (p) => p.amount,
      )
    : 0;

  /* ---- up to date */
  const credits = sum(paymentsToDate, (p) => p.amount);
  const debits = sum(billsToDate, netPayable);
  const beforeRefundable = debits - credits;
  const refundableHeld = sum(billsToDate, (b) => b.sdDeduction);
  const withholdHeld = sum(billsToDate, (b) => b.withholdDeduction) - sum(billsToDate, (b) => b.withholdReleased);
  const balance = beforeRefundable + refundableHeld + withholdHeld;

  /* ---- the worksheets: bills before payments on the same day, one running balance */
  type Ev = { kind: 'bill'; date: ISODate; bill: (typeof bills)[number] } | { kind: 'payment'; date: ISODate; payment: CalcPayment };
  const events: Ev[] = [
    ...billsToDate.map<Ev>((bill) => ({ kind: 'bill', date: bill.submissionDate, bill })),
    ...paymentsToDate.map<Ev>((payment) => ({ kind: 'payment', date: payment.paymentDate, payment })),
  ].sort((a, b) => a.date.localeCompare(b.date) || (a.kind === b.kind ? 0 : a.kind === 'bill' ? -1 : 1));

  const run = { balance: 0, retention: 0, hold: 0 };
  let billTotal = 0;
  let paidTotal = 0;
  const ledger: LedgerRow[] = [];
  const billingRegister: BillingRegisterRow[] = [];
  const paymentRegister: PaymentRegisterRow[] = [];
  const empty = {
    submission: null, month: null, from: null, to: null, fixed: null, variable: null, before: null, rate: null,
    gst: null, afterGst: null, statutory: null, sd: null, penalty: null, withhold: null, deductions: null,
    released: null, net: null, certified: null, short: null, paid: null, paymentDate: null,
  } as const;
  for (const e of events) {
    if (e.kind === 'bill') {
      const b = e.bill;
      const net = netPayable(b);
      run.balance += net;
      run.retention += b.sdDeduction;
      run.hold += b.withholdDeduction - b.withholdReleased;
      billTotal += b.totalAmount;
      ledger.push({
        id: b.id, kind: 'bill', date: e.date, entry: 'Billing', category: b.category,
        submission: b.submissionDate, month: b.serviceFrom, from: b.serviceFrom, to: b.serviceTo,
        fixed: b.fixedCharge, variable: b.variableCharge, before: b.beforeGst, rate: b.gstRate, gst: b.gstAmount,
        afterGst: b.totalAmount, statutory: b.statutoryDeduction, sd: b.sdDeduction, penalty: b.penaltyDeduction,
        withhold: b.withholdDeduction, deductions: totalDeduction(b), released: b.withholdReleased, net,
        certified: b.certifiedAmount, short: b.shortCertified, paid: null, paymentDate: null,
        balance: run.balance, retention: run.retention, hold: run.hold, after: run.balance + run.retention + run.hold,
      });
      billingRegister.push({
        id: b.id, date: e.date, entry: 'Billing', category: b.category, submission: b.submissionDate,
        month: b.serviceFrom, from: b.serviceFrom, to: b.serviceTo, fixed: b.fixedCharge, variable: b.variableCharge,
        before: b.beforeGst, rate: b.gstRate, gst: b.gstAmount, afterGst: b.totalAmount, balance: billTotal,
      });
    } else {
      const p = e.payment;
      run.balance -= p.amount;
      paidTotal += p.amount;
      ledger.push({
        ...empty, id: p.id, kind: 'payment', date: e.date, entry: 'Payment', category: p.category,
        paid: p.amount, paymentDate: p.paymentDate,
        balance: run.balance, retention: run.retention, hold: run.hold, after: run.balance + run.retention + run.hold,
      });
      paymentRegister.push({ id: p.id, date: e.date, entry: 'Payment', paymentDate: p.paymentDate, paid: p.amount, total: paidTotal });
    }
  }

  const billRows: BillRow[] = billsToDate.map((b, i) => ({ ...b, serial: i + 1, netPayable: netPayable(b) }));
  const paymentRows: PaymentRow[] = paymentsToDate.map((p, i) => ({ ...p, serial: i + 1 }));
  const serialOf = new Map(billRows.map((b) => [b.id, b.serial]));

  /* ---- aging: receipts eat the oldest bills first, against the certified amount (net payable until certified) */
  let pool = credits;
  const outstanding: OutstandingRow[] = [];
  const aging = emptyAging();
  for (const b of billsToDate) {
    let open = Math.max(0, b.certifiedAmount ?? netPayable(b));
    const applied = Math.min(open, pool);
    open -= applied;
    pool -= applied;
    if (open <= 0) continue;
    const days = diffDays(b.dueDate, to);
    outstanding.push({
      billId: b.id,
      serial: serialOf.get(b.id) ?? 0,
      serviceMonth: b.serviceMonth,
      submissionDate: b.submissionDate,
      dueDate: b.dueDate,
      certifiedAmount: b.certifiedAmount,
      outstanding: open,
      daysOverdue: days,
    });
    if (days < 0) {
      aging.notDue += open;
      continue;
    }
    aging.due += open;
    if (days <= 90) aging.overdue_0_90 += open;
    else if (days <= 180) aging.overdue_91_180 += open;
    else if (days <= 270) aging.overdue_181_270 += open;
    else if (days <= 365) aging.overdue_271_365 += open;
    else aging.overdue_beyond_365 += open;
  }

  /* ---- not submitted: months with no bill, valued at the latest bill */
  const unbilled: UnbilledRow[] = [];
  if (billsToDate.length) {
    const seen = new Set(billsToDate.map((b) => b.serviceFrom.slice(0, 7)));
    const latest = billsToDate[billsToDate.length - 1]!;
    const lastMonth = to.slice(0, 7);
    for (let m = billsToDate[0]!.serviceFrom.slice(0, 7); m <= lastMonth; m = addMonths(`${m}-01`, 1).slice(0, 7)) {
      if (seen.has(m)) continue;
      unbilled.push({
        month: m,
        from: `${m}-01`,
        to: monthEnd(`${m}-01`),
        beforeGst: latest.beforeGst,
        gstAmount: latest.gstAmount,
        total: latest.beforeGst + latest.gstAmount,
      });
    }
  }
  aging.notSubmitted = sum(unbilled, (u) => u.total);

  const totals: PlantTotals = {
    period: {
      totalBilled: sum(periodBills, (b) => b.totalAmount),
      gstAmount: sum(periodBills, (b) => b.gstAmount),
      certified: sum(periodBills, (b) => b.certifiedAmount ?? 0),
      netPayable: pDebit,
      received: pCredit,
      openingBalance,
      closingBalance: openingBalance + (pDebit - pCredit),
      billCount: periodBills.length,
      receiptCount: periodPayments.length,
    },
    upToDate: {
      totalBilled: sum(billsToDate, (b) => b.totalAmount),
      gstAmount: sum(billsToDate, (b) => b.gstAmount),
      received: credits,
      netPayable: debits,
      balanceBeforeRefundable: beforeRefundable,
      refundableHeld,
      withholdHeld,
      balance,
      billCount: billsToDate.length,
      receiptCount: paymentsToDate.length,
      from: billsToDate[0]?.serviceFrom ?? null,
      firstSubmission: billsToDate[0]?.submissionDate ?? null,
    },
    aging,
    gstRates: [...new Set(billsToDate.map((b) => Math.round(b.gstRate * 10000) / 100))].sort((a, b) => a - b),
  };

  return { totals, ledger, billingRegister, paymentRegister, bills: billRows, payments: paymentRows, outstanding, unbilled };
}
