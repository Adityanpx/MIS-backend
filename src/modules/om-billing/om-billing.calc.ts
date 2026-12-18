/**
 * O&M billing arithmetic, one plant at a time. Pure functions: no database, no Express.
 *
 * These rules are the client's own (Municipal_Operations_9_Plant_Dashboard_Revised.html) and must stay identical:
 *   - Bill amount after deduction = total − penalty − statutory − other   (SD and withholding are not in it)
 *   - Certified amount             = total − SD − penalty − withholding − statutory − other + withholding released
 *   - Receipts are applied bill by bill, oldest submission first, against the CERTIFIED amount of each bill
 *   - Aging is measured at the END of the selected period, not today
 *   - "Not submitted" = every service month from the first bill to the period end that has no bill,
 *     valued at the latest bill (before GST + GST)
 */
import { addMonths, diffDays, monthEnd, type ISODate } from '../../lib/dates';

/* ------------------------------------------------------------------ input rows */

export interface CalcBill {
  id: string;
  plantId: string;
  serviceMonth: string; // YYYY-MM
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
  certifiedAmount: number;
  notes: string | null;
}

export interface CalcPayment {
  id: string;
  plantId: string;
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
    afterDeduction: number;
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
    afterDeduction: number;
    balanceBeforeRefundable: number;
    sdHeld: number;
    withholdHeld: number;
    balance: number;
    billCount: number;
    receiptCount: number;
    /** First day of the first billed service month. */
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

export interface LedgerRow {
  kind: 'bill' | 'payment';
  id: string;
  date: ISODate;
  description: string;
  billed: number | null;
  received: number | null;
  balance: number;
}

export interface BillRow extends CalcBill {
  serviceFrom: ISODate;
  serviceTo: ISODate;
  /** 1-based position among this plant's bills (oldest first). */
  serial: number;
  trackerBalance: number;
}

export interface PaymentRow extends CalcPayment {
  serial: number;
  trackerBalance: number;
}

export interface OutstandingRow {
  billId: string;
  serial: number;
  serviceMonth: string;
  submissionDate: ISODate;
  dueDate: ISODate;
  certifiedAmount: number;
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
  ledger: LedgerRow[];
  bills: BillRow[];
  payments: PaymentRow[];
  /** Every bill with an open amount, with its age. The caller filters by aging block. */
  outstanding: OutstandingRow[];
  unbilled: UnbilledRow[];
  /** "Project-to-date totals" row of the bill register. */
  billTotals: Record<
    | 'fixedCharge'
    | 'variableCharge'
    | 'beforeGst'
    | 'gstAmount'
    | 'totalAmount'
    | 'sdDeduction'
    | 'penaltyDeduction'
    | 'withholdDeduction'
    | 'withholdReleased'
    | 'statutoryDeduction'
    | 'otherDeduction'
    | 'certifiedAmount'
    | 'balance',
    number
  >;
  /** "Project-to-date receipts" row of the payment register. */
  paymentTotals: { amount: number; balance: number };
}

/* ------------------------------------------------------------------ helpers */

const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);
const afterDeduction = (b: CalcBill) => b.totalAmount - b.penaltyDeduction - b.statutoryDeduction - b.otherDeduction;
const monthLabel = (ym: string) =>
  new Date(`${ym}-01T00:00:00Z`).toLocaleString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });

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
 * @param bills     every bill of the plant
 * @param payments  every payment of the plant
 * @param from      period start (inclusive); undefined = no opening balance
 * @param to        period end (inclusive); also the date aging is measured at
 */
export function computePlant(
  bills: CalcBill[],
  payments: CalcPayment[],
  from: ISODate | undefined,
  to: ISODate,
): PlantBillingResult {
  const byDate = <T>(key: (x: T) => string) => (a: T, b: T) => key(a).localeCompare(key(b));
  const billsToDate = bills.filter((b) => b.submissionDate <= to).sort(byDate((b) => b.submissionDate));
  const paymentsToDate = payments.filter((p) => p.paymentDate <= to).sort(byDate((p) => p.paymentDate));
  const periodBills = billsToDate.filter((b) => !from || b.submissionDate >= from);
  const periodPayments = paymentsToDate.filter((p) => !from || p.paymentDate >= from);

  /* ---- selected period */
  const pDebit = sum(periodBills, afterDeduction);
  const pCredit = sum(periodPayments, (p) => p.amount);
  const openingBalance = from
    ? sum(
        billsToDate.filter((b) => b.submissionDate < from),
        afterDeduction,
      ) - sum(
        paymentsToDate.filter((p) => p.paymentDate < from),
        (p) => p.amount,
      )
    : 0;

  /* ---- up to date */
  const certified = sum(billsToDate, (b) => b.certifiedAmount);
  const credits = sum(paymentsToDate, (p) => p.amount);
  const debits = sum(billsToDate, afterDeduction);
  const beforeRefundable = certified - credits;
  const sdHeld = sum(billsToDate, (b) => b.sdDeduction);
  const withholdHeld = sum(billsToDate, (b) => b.withholdDeduction) - sum(billsToDate, (b) => b.withholdReleased);
  const balance = beforeRefundable + sdHeld + withholdHeld;

  /* ---- ledger: bills before payments on the same day, one running balance */
  type Ev = { kind: 'bill' | 'payment'; id: string; date: ISODate; description: string; amount: number };
  const events: Ev[] = [
    ...billsToDate.map<Ev>((b) => ({
      kind: 'bill',
      id: b.id,
      date: b.submissionDate,
      description: `Bill · ${monthLabel(b.serviceMonth)}`,
      amount: afterDeduction(b),
    })),
    ...paymentsToDate.map<Ev>((p) => ({
      kind: 'payment',
      id: p.id,
      date: p.paymentDate,
      description: `Client payment · ${p.reference || 'Payment entry'}`,
      amount: p.amount,
    })),
  ].sort((a, b) => a.date.localeCompare(b.date) || (a.kind === 'bill' ? -1 : 1));
  let running = 0;
  const eventBalance = new Map<string, number>();
  const ledger: LedgerRow[] = events.map((e) => {
    running += e.kind === 'bill' ? e.amount : -e.amount;
    eventBalance.set(e.id, running);
    return {
      kind: e.kind,
      id: e.id,
      date: e.date,
      description: e.description,
      billed: e.kind === 'bill' ? e.amount : null,
      received: e.kind === 'payment' ? e.amount : null,
      balance: running,
    };
  });

  /* ---- registers */
  const billRows: BillRow[] = billsToDate.map((b, i) => ({
    ...b,
    serviceFrom: `${b.serviceMonth}-01`,
    serviceTo: monthEnd(`${b.serviceMonth}-01`),
    serial: i + 1,
    trackerBalance: eventBalance.get(b.id) ?? 0,
  }));
  const paymentRows: PaymentRow[] = paymentsToDate.map((p, i) => ({
    ...p,
    serial: i + 1,
    trackerBalance: eventBalance.get(p.id) ?? 0,
  }));
  const serialOf = new Map(billRows.map((b) => [b.id, b.serial]));

  /* ---- aging: receipts eat the oldest bills first, against the certified amount */
  let pool = credits;
  const outstanding: OutstandingRow[] = [];
  const aging = emptyAging();
  for (const b of billsToDate) {
    let open = Math.max(0, b.certifiedAmount);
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
    const seen = new Set(billsToDate.map((b) => b.serviceMonth));
    const latest = billsToDate[billsToDate.length - 1]!;
    const lastMonth = to.slice(0, 7);
    for (let m = billsToDate[0]!.serviceMonth; m <= lastMonth; m = addMonths(`${m}-01`, 1).slice(0, 7)) {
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
      certified: sum(periodBills, (b) => b.certifiedAmount),
      afterDeduction: pDebit,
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
      afterDeduction: debits,
      balanceBeforeRefundable: beforeRefundable,
      sdHeld,
      withholdHeld,
      balance,
      billCount: billsToDate.length,
      receiptCount: paymentsToDate.length,
      from: billsToDate[0] ? `${billsToDate[0].serviceMonth}-01` : null,
      firstSubmission: billsToDate[0]?.submissionDate ?? null,
    },
    aging,
    gstRates: [...new Set(billsToDate.map((b) => Math.round(b.gstRate * 10000) / 100))],
  };

  return {
    totals,
    ledger,
    bills: billRows,
    payments: paymentRows,
    outstanding,
    unbilled,
    billTotals: {
      fixedCharge: sum(billsToDate, (b) => b.fixedCharge),
      variableCharge: sum(billsToDate, (b) => b.variableCharge),
      beforeGst: sum(billsToDate, (b) => b.beforeGst),
      gstAmount: totals.upToDate.gstAmount,
      totalAmount: totals.upToDate.totalBilled,
      sdDeduction: sdHeld,
      penaltyDeduction: sum(billsToDate, (b) => b.penaltyDeduction),
      withholdDeduction: sum(billsToDate, (b) => b.withholdDeduction),
      withholdReleased: sum(billsToDate, (b) => b.withholdReleased),
      statutoryDeduction: sum(billsToDate, (b) => b.statutoryDeduction),
      otherDeduction: sum(billsToDate, (b) => b.otherDeduction),
      certifiedAmount: certified,
      balance,
    },
    paymentTotals: { amount: credits, balance },
  };
}
