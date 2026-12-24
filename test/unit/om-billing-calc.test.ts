import { computePlant, netPayable, type CalcBill, type CalcPayment } from '../../src/modules/om-billing/om-billing.calc';

/**
 * The client's own tracker (O&M BILLING & PAYMENT TRACKER.xlsx, ACCOUNT LEDGER sheet), STP-120:
 * 20 monthly bills April 2025 … November 2026 (submitted on the 5th of the next month) and 3 lump-sum payments.
 * Statutory 4% and SD/Retain 5% (only the SD/Retain 5% is the refundable column) of the amount before GST; April 2025 carries ₹5,00,000 penalty and ₹2,00,000 withhold,
 * the withhold is released with the October 2025 bill. The expected figures are the workbook's and the dashboard's.
 */
const addMonth = (ym: string, n: number): string => {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};
const lastDay = (ym: string) => {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
const plus45 = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) + 45 * 86_400_000).toISOString().slice(0, 10);

const bill = (i: number): CalcBill => {
  const month = addMonth('2025-04', i);
  const submissionDate = `${addMonth(month, 1)}-05`;
  const high = i >= 12; // from April 2026 the monthly rate rises
  const fixedCharge = high ? 2_200_000 : 2_000_000;
  const variableCharge = high ? 1_400_000 : 1_200_000;
  const beforeGst = fixedCharge + variableCharge;
  const gstAmount = beforeGst * 0.18;
  return {
    id: `b${i}`,
    plantId: 'p1',
    category: 'O&M',
    serviceMonth: month,
    serviceFrom: `${month}-01`,
    serviceTo: lastDay(month),
    submissionDate,
    dueDate: plus45(submissionDate),
    fixedCharge,
    variableCharge,
    beforeGst,
    gstRate: 0.18,
    gstAmount,
    totalAmount: beforeGst + gstAmount,
    statutoryDeduction: beforeGst * 0.04,
    sdDeduction: beforeGst * 0.05,
    penaltyDeduction: i === 0 ? 500_000 : 0,
    withholdDeduction: i === 0 ? 200_000 : 0,
    withholdReleased: i === 6 ? 200_000 : 0, // October 2025 bill
    otherDeduction: 0,
    shortCertified: 0,
    certifiedAmount: null,
    notes: null,
  };
};
// the client certified every sample bill in full (certified = net payable)
const BILLS = Array.from({ length: 20 }, (_, i) => bill(i)).map((b) => ({ ...b, certifiedAmount: netPayable(b) }));
const pay = (id: string, paymentDate: string, amount: number): CalcPayment => ({
  id,
  plantId: 'p1',
  category: 'O&M',
  paymentDate,
  amount,
  reference: null,
  notes: null,
});
const PAYMENTS = [pay('y1', '2025-06-12', 4_500_000), pay('y2', '2026-03-13', 20_000_000), pay('y3', '2026-12-11', 42_500_000)];

describe('O&M billing (the client tracker and revised dashboard rules)', () => {
  it('a bill: net payable = total − (statutory + SD + penalty + withhold) + released; short = net − certified', () => {
    const uncertified = [BILLS[0]!, BILLS[1]!].map((b) => ({ ...b, certifiedAmount: null }));
    const r = computePlant(uncertified, [], undefined, '2025-12-31');
    // April 2025: 3,776,000 − (128,000 + 160,000 + 500,000 + 200,000) = 2,788,000
    expect(r.bills[0]!.netPayable).toBe(2_788_000);
    // not certified yet: nothing certified, nothing short, and ageing still counts the net payable
    expect(r.bills[0]!.certifiedAmount).toBeNull();
    expect(r.bills[0]!.shortCertified).toBe(0);
    expect(r.outstanding[0]!.outstanding).toBe(2_788_000);
    expect(r.bills[1]!.netPayable).toBe(3_488_000);
    const short = { ...BILLS[1]!, certifiedAmount: 3_400_000 };
    const s = computePlant([short], [], undefined, '2025-12-31');
    expect(s.bills[0]!.netPayable).toBe(3_488_000);
    expect(s.bills[0]!.certifiedAmount).toBe(3_400_000);
    expect(s.bills[0]!.shortCertified).toBe(88_000);
    expect(s.outstanding[0]!.outstanding).toBe(3_400_000);
    expect(s.ledger[0]).toMatchObject({ net: 3_488_000, certified: 3_400_000, short: 88_000 });
  });

  it('ACCOUNT LEDGER: the workbook running columns Y, AA, AB, AC', () => {
    const r = computePlant(BILLS, PAYMENTS, undefined, '2026-12-31');
    // workbook rows 7, 8, 9 (payment), 10 … 29
    expect(r.ledger.map((l) => [l.entry, l.balance, l.retention, l.hold, l.after]).slice(0, 4)).toEqual([
      ['Billing', 2_788_000, 160_000, 200_000, 3_148_000],
      ['Billing', 6_276_000, 320_000, 200_000, 6_796_000],
      ['Payment', 1_776_000, 320_000, 200_000, 2_296_000],
      ['Billing', 5_264_000, 480_000, 200_000, 5_944_000],
    ]);
    const last = r.ledger[r.ledger.length - 1]!;
    expect(r.ledger).toHaveLength(23);
    expect([last.balance, last.retention, last.hold, last.after]).toEqual([5_748_000, 3_360_000, 0, 9_108_000]);
    // the October 2025 bill releases the withhold: hold falls from 200,000 to 0
    expect(r.ledger.find((l) => l.id === 'b6')!.hold).toBe(0);
    // payment rows carry only the payment columns
    const p = r.ledger[2]!;
    expect([p.paid, p.paymentDate, p.fixed, p.net]).toEqual([4_500_000, '2025-06-12', null, null]);
  });

  it('registers: bill side with running amount after GST, payment side with running total paid', () => {
    const r = computePlant(BILLS, PAYMENTS, undefined, '2026-12-31');
    expect(r.billingRegister).toHaveLength(20);
    expect(r.billingRegister[19]!.balance).toBe(79_296_000);
    expect(r.paymentRegister.map((x) => x.total)).toEqual([4_500_000, 24_500_000, 67_000_000]);
  });

  it('cards at 30-09-2026: the client dashboard screenshot', () => {
    const r = computePlant(BILLS, PAYMENTS, '2026-09-01', '2026-09-30');
    expect(r.totals.period).toEqual({
      totalBilled: 4_248_000,
      gstAmount: 648_000,
      certified: 3_924_000,
      netPayable: 3_924_000,
      received: 0,
      openingBalance: 32_552_000,
      closingBalance: 36_476_000,
      billCount: 1,
      receiptCount: 0,
    });
    expect(r.totals.upToDate).toMatchObject({
      totalBilled: 66_552_000,
      gstAmount: 10_152_000,
      received: 24_500_000,
      netPayable: 60_976_000,
      balanceBeforeRefundable: 36_476_000,
      refundableHeld: 2_820_000,
      withholdHeld: 0,
      balance: 39_296_000,
      billCount: 17,
      receiptCount: 2,
      from: '2025-04-01',
    });
    expect(r.totals.gstRates).toEqual([18]);
    // the worksheets run to the period end only: the 11-12-2026 payment and the later bills are not shown
    expect(r.ledger).toHaveLength(19);
    expect(r.ledger[r.ledger.length - 1]!.after).toBe(39_296_000);
  });

  it('aging at 30-09-2026: receipts clear the oldest certified amounts first (client screenshot)', () => {
    const r = computePlant(BILLS, PAYMENTS, '2026-09-01', '2026-09-30');
    expect(r.totals.aging).toEqual({
      due: 32_552_000,
      notDue: 3_924_000,
      notSubmitted: 4_248_000,
      overdue_0_90: 11_772_000,
      overdue_91_180: 10_900_000,
      overdue_181_270: 9_880_000,
      overdue_271_365: 0,
      overdue_beyond_365: 0,
    });
    // ₹2,45,00,000 clears every bill through October 2025; the rest eats into November 2025
    expect(r.outstanding[0]).toMatchObject({ serviceMonth: '2025-11', outstanding: 2_904_000, daysOverdue: 254 });
    expect(r.outstanding).toHaveLength(10);
  });

  it('not submitted: the month of the period end counts when it has no bill yet', () => {
    const r = computePlant(BILLS, PAYMENTS, '2026-09-01', '2026-09-30');
    expect(r.unbilled.map((u) => [u.month, u.from, u.to, u.total])).toEqual([['2026-09', '2026-09-01', '2026-09-30', 4_248_000]]);
    // a skipped month in the middle is listed too
    const gap = computePlant(BILLS.filter((b) => b.id !== 'b3'), [], undefined, '2026-12-31');
    expect(gap.unbilled.map((u) => u.month)).toEqual(['2025-07', '2026-12']);
  });

  it('cards at 22-12-2026: after the ₹4.25 Cr payment', () => {
    const r = computePlant(BILLS, PAYMENTS, '2026-12-01', '2026-12-22');
    expect(r.totals.period).toMatchObject({ received: 42_500_000, openingBalance: 44_324_000, closingBalance: 5_748_000 });
    expect(r.totals.upToDate.balanceBeforeRefundable).toBe(5_748_000);
    expect(r.totals.aging.due).toBe(1_824_000);
    expect(r.totals.aging.notDue).toBe(3_924_000);
  });

  it('nothing billed yet', () => {
    const r = computePlant([], [], '2025-04-01', '2025-04-30');
    expect(r.ledger).toEqual([]);
    expect(r.totals.upToDate.from).toBeNull();
    expect(r.totals.aging.notSubmitted).toBe(0);
  });
});
