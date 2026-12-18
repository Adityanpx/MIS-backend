import { computePlant, type CalcBill, type CalcPayment } from '../../src/modules/om-billing/om-billing.calc';

/** The first rows of the client's own tracker (STP-120): April 2025 carries a ₹5,00,000 penalty. */
const bill = (o: Partial<CalcBill> & Pick<CalcBill, 'id' | 'serviceMonth' | 'submissionDate' | 'dueDate'>): CalcBill => ({
  plantId: 'p1',
  fixedCharge: 2_000_000,
  variableCharge: 1_200_000,
  beforeGst: 3_200_000,
  gstRate: 0.18,
  gstAmount: 576_000,
  totalAmount: 3_776_000,
  penaltyDeduction: 0,
  sdDeduction: 160_000,
  withholdDeduction: 0,
  withholdReleased: 0,
  statutoryDeduction: 0,
  otherDeduction: 0,
  certifiedAmount: 3_616_000,
  notes: null,
  ...o,
});

const apr = bill({
  id: 'b-apr',
  serviceMonth: '2025-04',
  submissionDate: '2025-05-05',
  dueDate: '2025-06-19',
  penaltyDeduction: 500_000,
  withholdDeduction: 200_000,
  certifiedAmount: 2_916_000,
});
const may = bill({ id: 'b-may', serviceMonth: '2025-05', submissionDate: '2025-06-05', dueDate: '2025-07-20' });
const jun = bill({ id: 'b-jun', serviceMonth: '2025-06', submissionDate: '2025-07-05', dueDate: '2025-08-19' });
const pay = (id: string, paymentDate: string, amount: number, reference: string | null = null): CalcPayment => ({
  id,
  plantId: 'p1',
  paymentDate,
  amount,
  reference,
  notes: null,
});

describe('O&M billing (the client dashboard rules)', () => {
  it('ledger: bill = total − penalty − statutory − other, running balance, bills before payments', () => {
    const r = computePlant([apr, may, jun], [pay('p-1', '2025-06-12', 4_500_000, 'Payment tracker · row 8')], undefined, '2025-12-31');
    expect(r.ledger.map((l) => [l.date, l.description, l.billed, l.received, l.balance])).toEqual([
      ['2025-05-05', 'Bill · April 2025', 3_276_000, null, 3_276_000],
      ['2025-06-05', 'Bill · May 2025', 3_776_000, null, 7_052_000],
      ['2025-06-12', 'Client payment · Payment tracker · row 8', null, 4_500_000, 2_552_000],
      ['2025-07-05', 'Bill · June 2025', 3_776_000, null, 6_328_000],
    ]);
    expect(r.bills.map((b) => b.trackerBalance)).toEqual([3_276_000, 7_052_000, 6_328_000]);
    expect(r.payments[0]!.trackerBalance).toBe(2_552_000);
  });

  it('statutory and other deductions reduce the amount billed', () => {
    const b = bill({ id: 'x', serviceMonth: '2025-04', submissionDate: '2025-05-05', dueDate: '2025-06-19', statutoryDeduction: 10_000, otherDeduction: 5_000 });
    const r = computePlant([b], [], undefined, '2025-12-31');
    expect(r.totals.upToDate.afterDeduction).toBe(3_776_000 - 15_000);
    expect(r.ledger[0]!.billed).toBe(3_761_000);
  });

  it('cards: selected period, opening balance, up-to-date refundable amounts', () => {
    const r = computePlant([apr, may, jun], [pay('p-1', '2025-06-12', 4_500_000)], '2025-06-01', '2025-07-31');
    const t = r.totals;
    expect(t.period).toMatchObject({
      totalBilled: 3_776_000 * 2, // May + June bills submitted in the period
      afterDeduction: 3_776_000 * 2,
      certified: 3_616_000 * 2,
      received: 4_500_000,
      openingBalance: 3_276_000, // April, billed before the period
      billCount: 2,
      receiptCount: 1,
    });
    expect(t.period.closingBalance).toBe(3_276_000 + 7_552_000 - 4_500_000);
    expect(t.upToDate).toMatchObject({
      totalBilled: 3_776_000 * 3,
      gstAmount: 576_000 * 3,
      received: 4_500_000,
      sdHeld: 480_000,
      withholdHeld: 200_000,
      billCount: 3,
      receiptCount: 1,
      from: '2025-04-01',
    });
    // before refundable = certified − received; balance = + SD held + withholding held
    expect(t.upToDate.balanceBeforeRefundable).toBe(2_916_000 + 3_616_000 * 2 - 4_500_000);
    expect(t.upToDate.balance).toBe(t.upToDate.balanceBeforeRefundable + 480_000 + 200_000);
    expect(t.gstRates).toEqual([18]);
  });

  it('aging: receipts clear the oldest certified amounts first; measured at the period end', () => {
    // paid 3,000,000: April (certified 2,916,000) is cleared, 84,000 of May is cleared
    const r = computePlant([apr, may], [pay('p-1', '2025-07-01', 3_000_000)], undefined, '2025-12-31');
    expect(r.outstanding.map((o) => [o.serviceMonth, o.outstanding])).toEqual([['2025-05', 3_616_000 - 84_000]]);
    // May is due 2025-07-20; at 2025-12-31 that is 164 days overdue → 91–180 block
    expect(r.outstanding[0]!.daysOverdue).toBe(164);
    expect(r.totals.aging).toMatchObject({ due: 3_532_000, overdue_91_180: 3_532_000, overdue_0_90: 0, notDue: 0 });
  });

  it('a bill not yet due at the period end is "not due"', () => {
    const r = computePlant([may], [], undefined, '2025-07-01');
    expect(r.totals.aging.notDue).toBe(3_616_000);
    expect(r.totals.aging.due).toBe(0);
    expect(r.outstanding[0]!.daysOverdue).toBeLessThan(0);
  });

  it('not submitted: months without a bill, valued at the latest bill (before GST + GST)', () => {
    // bills for April and June only → May is missing; the period runs to the end of July → July is missing too
    const r = computePlant([apr, jun], [], undefined, '2025-07-31');
    expect(r.unbilled.map((u) => [u.month, u.from, u.to, u.total])).toEqual([
      ['2025-05', '2025-05-01', '2025-05-31', 3_776_000],
      ['2025-07', '2025-07-01', '2025-07-31', 3_776_000],
    ]);
    expect(r.totals.aging.notSubmitted).toBe(3_776_000 * 2);
  });

  it('register totals', () => {
    const r = computePlant([apr, may], [pay('p-1', '2025-07-01', 1_000_000)], undefined, '2025-12-31');
    expect(r.billTotals).toMatchObject({
      fixedCharge: 4_000_000,
      beforeGst: 6_400_000,
      totalAmount: 7_552_000,
      sdDeduction: 320_000,
      penaltyDeduction: 500_000,
      withholdDeduction: 200_000,
      certifiedAmount: 6_532_000,
    });
    expect(r.paymentTotals.amount).toBe(1_000_000);
    expect(r.billTotals.balance).toBe(r.paymentTotals.balance);
    expect(r.billTotals.balance).toBe(r.ledger[r.ledger.length - 1]!.balance);
  });

  it('nothing billed yet', () => {
    const r = computePlant([], [], '2025-04-01', '2025-04-30');
    expect(r.ledger).toEqual([]);
    expect(r.totals.upToDate.from).toBeNull();
    expect(r.totals.aging.notSubmitted).toBe(0);
  });
});
