import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { many, maybeOne, one } from '../../db/sql';
import { withTenant } from '../../db/tenant';
import { tenantTx } from '../../lib/context';
import { badRequest, notFound } from '../../lib/errors';
import type { RequestMeta } from '../../lib/request-meta';
import type { ClientCtx } from '../../types/express';
import { clientActor, diff, writeAudit } from '../audit/audit.service';
import { todayIST } from '../../lib/dates';
import { computePlant, emptyAging, shortCertifiedOf, type CalcBill, type CalcPayment, type OmCategory, type PlantBillingResult, type PlantTotals } from './om-billing.calc';
import { DEFAULT_DUE_DAYS, type omBillCreateBody, type omBillPatchBody, type omPaymentCreateBody, type omPaymentPatchBody } from '../../shared/schemas/om-billing';

type Ctx = ClientCtx;
const T = (ctx: Ctx) => tenantTx(ctx);

/* ------------------------------------------------------------------ computed helpers */

/** Add N calendar days to an ISO date. */
function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ column aliases */

const BILL_COLS = `
  id, plant_id AS "plantId", category, service_month AS "serviceMonth",
  service_from AS "serviceFrom", service_to AS "serviceTo",
  submission_date AS "submissionDate", due_date AS "dueDate",
  fixed_charge AS "fixedCharge", variable_charge AS "variableCharge",
  before_gst AS "beforeGst", gst_rate AS "gstRate", gst_amount AS "gstAmount",
  total_amount AS "totalAmount",
  penalty_deduction AS "penaltyDeduction", sd_deduction AS "sdDeduction",
  withhold_deduction AS "withholdDeduction", withhold_released AS "withholdReleased",
  statutory_deduction AS "statutoryDeduction", other_deduction AS "otherDeduction",
  short_certified AS "shortCertified", certified_amount AS "certifiedAmount",
  notes, created_at AS "createdAt", updated_at AS "updatedAt"`;

const PAYMENT_COLS = `
  id, plant_id AS "plantId", category,
  payment_date AS "paymentDate", amount, reference, notes,
  created_at AS "createdAt", updated_at AS "updatedAt"`;

/* ------------------------------------------------------------------ bills CRUD */

export async function listBills(
  ctx: Ctx,
  q: { plantId?: string; from?: string; to?: string; page: number; pageSize: number; sort?: string },
) {
  return withTenant(T(ctx), async (tx) => {
    const where = ['tenant_id = $1'];
    const params: unknown[] = [ctx.tenantId];
    let idx = 2;
    if (q.plantId) { where.push(`plant_id = $${idx++}`); params.push(q.plantId); }
    if (q.from) { where.push(`submission_date >= $${idx++}`); params.push(q.from); }
    if (q.to) { where.push(`submission_date <= $${idx++}`); params.push(q.to); }
    // Restrict plant-operator users to their own plants
    if (!ctx.isClientAdmin && !ctx.isManagement) {
      const ids = Object.keys(ctx.plantRoles);
      if (ids.length === 0) return { items: [], total: 0 };
      where.push(`plant_id = ANY($${idx++})`);
      params.push(ids);
    }
    const w = where.join(' AND ');
    const total = +(await one<{ c: string }>(tx, `SELECT count(*)::text AS c FROM app.om_bills WHERE ${w}`, params)).c;
    const limit = q.pageSize;
    const offset = (q.page - 1) * limit;
    const items = await many(tx,
      `SELECT ${BILL_COLS} FROM app.om_bills WHERE ${w}
       ORDER BY submission_date DESC, created_at DESC LIMIT $${idx++} OFFSET $${idx++}`,
      [...params, limit, offset]);
    return { items, total };
  });
}

export async function getBill(ctx: Ctx, id: string) {
  return withTenant(T(ctx), async (tx) => {
    const bill = await maybeOne(tx, `SELECT ${BILL_COLS} FROM app.om_bills WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, id]);
    if (!bill) throw notFound('Bill');
    return bill;
  });
}

/** Last day of the one month that starts on `from`: 1 Jan → 31 Jan, 3 Jan → 2 Feb, 31 Jan → 28 Feb. */
export function oneMonthEnd(from: string): string {
  const [y, m, d] = from.split('-').map(Number) as [number, number, number];
  const nextMonthDays = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const end = d > nextMonthDays ? Date.UTC(y, m, nextMonthDays) : Date.UTC(y, m, d - 1);
  return new Date(end).toISOString().slice(0, 10);
}

/** The work done period is exactly one month, and neither it nor the submission date can be in the future. */
function assertBillDates(serviceFrom: string, serviceTo: string, submissionDate: string, checkPeriod = true) {
  if (checkPeriod && serviceTo !== oneMonthEnd(serviceFrom))
    throw badRequest('INVALID_RANGE', 'The work done period must be exactly one month');
  const today = todayIST();
  if (submissionDate > today) throw badRequest('FUTURE_DATE', 'Bill submission date cannot be after today');
  if (serviceTo > today) throw badRequest('FUTURE_DATE', 'Work done period cannot be after today');
}

/** The certified amount cannot exceed the net payable. Returns the short certified amount. */
function checkCertified(b: CalcBill): number {
  const short = shortCertifiedOf(b);
  if (short < 0) throw badRequest('CERTIFIED_TOO_HIGH', 'Client certified amount cannot be more than the net payable amount');
  return short;
}

export async function createBill(ctx: Ctx, b: z.infer<typeof omBillCreateBody>, meta: RequestMeta) {
  const id = randomUUID();
  const beforeGst = b.fixedCharge + b.variableCharge;
  const gstAmount = Math.round(beforeGst * b.gstRate * 100) / 100;
  const totalAmount = beforeGst + gstAmount;
  const parts = {
    statutoryDeduction: b.statutoryDeduction ?? 0, sdDeduction: b.sdDeduction ?? 0, penaltyDeduction: b.penaltyDeduction ?? 0,
    withholdDeduction: b.withholdDeduction ?? 0, otherDeduction: b.otherDeduction ?? 0,
    withholdReleased: b.withholdReleased ?? 0,
  };
  const certifiedAmount = b.certifiedAmount ?? null;
  const shortCertified = checkCertified({ totalAmount, ...parts, certifiedAmount } as CalcBill);
  assertBillDates(b.serviceFrom, b.serviceTo, b.submissionDate);
  const dueDate = addDays(b.submissionDate, b.dueDays ?? DEFAULT_DUE_DAYS);
  const serviceMonth = b.serviceFrom.slice(0, 7);

  return withTenant(T(ctx), async (tx) => {
    await tx.query(
      `INSERT INTO app.om_bills (
        id, tenant_id, plant_id, category, service_month, service_from, service_to, submission_date, due_date,
        fixed_charge, variable_charge, before_gst, gst_rate, gst_amount, total_amount,
        penalty_deduction, sd_deduction, withhold_deduction, withhold_released,
        statutory_deduction, other_deduction, short_certified, certified_amount,
        notes, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)`,
      [
        id, ctx.tenantId, b.plantId, b.category, serviceMonth, b.serviceFrom, b.serviceTo, b.submissionDate, dueDate,
        b.fixedCharge, b.variableCharge, beforeGst, b.gstRate, gstAmount, totalAmount,
        parts.penaltyDeduction, parts.sdDeduction, parts.withholdDeduction, parts.withholdReleased,
        parts.statutoryDeduction, parts.otherDeduction, shortCertified, certifiedAmount,
        b.notes ?? null, ctx.userId,
      ],
    );
    await writeAudit(tx, clientActor(ctx), {
      action: 'om_bill.create', entity: 'om_bill', entityId: id, after: { ...b, totalAmount, certifiedAmount },
    }, meta);
    return one(tx, `SELECT ${BILL_COLS} FROM app.om_bills WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, id]);
  });
}

export async function patchBill(ctx: Ctx, id: string, patch: z.infer<typeof omBillPatchBody>, meta: RequestMeta) {
  return withTenant(T(ctx), async (tx) => {
    const before = await maybeOne<Record<string, unknown>>(tx,
      `SELECT ${BILL_COLS} FROM app.om_bills WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, id]);
    if (!before) throw notFound('Bill');

    // Recompute amounts from updated fields
    const n = (k: string) => Number(before[k] ?? 0);
    const fixed = patch.fixedCharge ?? n('fixedCharge');
    const variable = patch.variableCharge ?? n('variableCharge');
    const rate = patch.gstRate ?? n('gstRate');
    const beforeGst = fixed + variable;
    const gstAmount = Math.round(beforeGst * rate * 100) / 100;
    const totalAmount = beforeGst + gstAmount;
    const parts = {
      sdDeduction: patch.sdDeduction ?? n('sdDeduction'),
      penaltyDeduction: patch.penaltyDeduction ?? n('penaltyDeduction'),
      withholdDeduction: patch.withholdDeduction ?? n('withholdDeduction'),
      withholdReleased: patch.withholdReleased ?? n('withholdReleased'),
      statutoryDeduction: patch.statutoryDeduction ?? n('statutoryDeduction'),
      otherDeduction: patch.otherDeduction ?? n('otherDeduction'),
    };
    // null clears the certification; leaving the field out keeps what is stored
    const certifiedAmount = patch.certifiedAmount !== undefined
      ? patch.certifiedAmount
      : before.certifiedAmount === null ? null : n('certifiedAmount');
    const shortCertified = checkCertified({ totalAmount, ...parts, certifiedAmount } as CalcBill);
    const submissionDate = patch.submissionDate ?? toDay(before.submissionDate);
    // keep the bill's own payment term unless a new one is given
    const oldTerm = Math.round((Date.parse(`${toDay(before.dueDate)}T00:00:00Z`) - Date.parse(`${toDay(before.submissionDate)}T00:00:00Z`)) / 86_400_000);
    const dueDate = addDays(submissionDate, patch.dueDays ?? (Number.isFinite(oldTerm) ? oldTerm : DEFAULT_DUE_DAYS));
    const serviceFrom = patch.serviceFrom ?? toDay(before.serviceFrom);
    const serviceTo = patch.serviceTo ?? toDay(before.serviceTo);
    // bills saved before the one-month rule keep their period until it is changed
    const periodChanged = serviceFrom !== toDay(before.serviceFrom) || serviceTo !== toDay(before.serviceTo);
    assertBillDates(serviceFrom, serviceTo, submissionDate, periodChanged);

    await tx.query(
      `UPDATE app.om_bills SET
        category = $3, service_month = $4, service_from = $5, service_to = $6, submission_date = $7, due_date = $8,
        fixed_charge = $9, variable_charge = $10, before_gst = $11, gst_rate = $12, gst_amount = $13, total_amount = $14,
        penalty_deduction = $15, sd_deduction = $16, withhold_deduction = $17, withhold_released = $18,
        statutory_deduction = $19, other_deduction = $20, short_certified = $21, certified_amount = $22,
        notes = $23, updated_at = now()
       WHERE tenant_id = $1 AND id = $2`,
      [
        ctx.tenantId, id,
        patch.category ?? before.category, serviceFrom.slice(0, 7), serviceFrom, serviceTo, submissionDate, dueDate,
        fixed, variable, beforeGst, rate, gstAmount, totalAmount,
        parts.penaltyDeduction, parts.sdDeduction, parts.withholdDeduction, parts.withholdReleased,
        parts.statutoryDeduction, parts.otherDeduction, shortCertified, certifiedAmount,
        patch.notes !== undefined ? (patch.notes ?? null) : before.notes,
      ],
    );
    const after = await one<Record<string, unknown>>(tx,
      `SELECT ${BILL_COLS} FROM app.om_bills WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, id]);
    await writeAudit(tx, clientActor(ctx), {
      action: 'om_bill.update', entity: 'om_bill', entityId: id, before: diff(before, after), after: diff(after, before),
    }, meta);
    return after;
  });
}

/* ------------------------------------------------------------------ payments CRUD */

export async function listPayments(
  ctx: Ctx,
  q: { plantId?: string; from?: string; to?: string; page: number; pageSize: number; sort?: string },
) {
  return withTenant(T(ctx), async (tx) => {
    const where = ['tenant_id = $1'];
    const params: unknown[] = [ctx.tenantId];
    let idx = 2;
    if (q.plantId) { where.push(`plant_id = $${idx++}`); params.push(q.plantId); }
    if (q.from) { where.push(`payment_date >= $${idx++}`); params.push(q.from); }
    if (q.to) { where.push(`payment_date <= $${idx++}`); params.push(q.to); }
    if (!ctx.isClientAdmin && !ctx.isManagement) {
      const ids = Object.keys(ctx.plantRoles);
      if (ids.length === 0) return { items: [], total: 0 };
      where.push(`plant_id = ANY($${idx++})`);
      params.push(ids);
    }
    const w = where.join(' AND ');
    const total = +(await one<{ c: string }>(tx, `SELECT count(*)::text AS c FROM app.om_payments WHERE ${w}`, params)).c;
    const limit = q.pageSize;
    const offset = (q.page - 1) * limit;
    const items = await many(tx,
      `SELECT ${PAYMENT_COLS} FROM app.om_payments WHERE ${w}
       ORDER BY payment_date DESC, created_at DESC LIMIT $${idx++} OFFSET $${idx++}`,
      [...params, limit, offset]);
    return { items, total };
  });
}

export async function createPayment(ctx: Ctx, b: z.infer<typeof omPaymentCreateBody>, meta: RequestMeta) {
  const id = randomUUID();
  return withTenant(T(ctx), async (tx) => {
    await tx.query(
      `INSERT INTO app.om_payments (id, tenant_id, plant_id, category, payment_date, amount, reference, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, ctx.tenantId, b.plantId, b.category, b.paymentDate, b.amount, b.reference ?? null, b.notes ?? null, ctx.userId],
    );
    await writeAudit(tx, clientActor(ctx), {
      action: 'om_payment.create', entity: 'om_payment', entityId: id, after: b,
    }, meta);
    return one(tx, `SELECT ${PAYMENT_COLS} FROM app.om_payments WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, id]);
  });
}

export async function patchPayment(ctx: Ctx, id: string, patch: z.infer<typeof omPaymentPatchBody>, meta: RequestMeta) {
  return withTenant(T(ctx), async (tx) => {
    const before = await maybeOne<Record<string, unknown>>(tx,
      `SELECT ${PAYMENT_COLS} FROM app.om_payments WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, id]);
    if (!before) throw notFound('Payment');
    await tx.query(
      `UPDATE app.om_payments SET
        payment_date = $3, amount = $4, reference = $5, notes = $6, category = $7, updated_at = now()
       WHERE tenant_id = $1 AND id = $2`,
      [
        ctx.tenantId, id,
        patch.paymentDate ?? toDay(before.paymentDate),
        patch.amount ?? before.amount,
        patch.reference !== undefined ? (patch.reference ?? null) : before.reference,
        patch.notes !== undefined ? (patch.notes ?? null) : before.notes,
        patch.category ?? before.category,
      ],
    );
    const after = await one<Record<string, unknown>>(tx,
      `SELECT ${PAYMENT_COLS} FROM app.om_payments WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, id]);
    await writeAudit(tx, clientActor(ctx), {
      action: 'om_payment.update', entity: 'om_payment', entityId: id, before: diff(before, after), after: diff(after, before),
    }, meta);
    return after;
  });
}

/* ------------------------------------------------------------------ summary / plant-wise detail */

export interface OmSummaryResult {
  /** The date aging is measured at (the period end, or today when no period is given). */
  asOf: string;
  from: string | null;
  /** Distinct GST rates (percent) of the bills counted, e.g. [18]. */
  gstRates: number[];
  /** Selected period card */
  selectedPeriod: {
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
    from: string | null;
    totalBilled: number;
    gstAmount: number;
    received: number;
    netPayable: number;
    balanceBeforeRefundable: number;
    refundableHeld: number;
    withholdHeld: number;
    balanceIncludingRefundable: number;
    billCount: number;
    receiptCount: number;
  };
  /** 8 aging blocks: the sum of the plants' own figures. */
  aging: PlantTotals['aging'];
}

export interface OmPlantBilling extends PlantBillingResult {
  plantId: string;
  plantName: string;
  plantCode: string;
  plantType: string;
  capacityMld: number;
}

export interface OmDetailResult {
  asOf: string;
  from: string | null;
  plants: OmPlantBilling[];
}

interface BillingQuery {
  plantId?: string;
  plantIds?: string[];
  from?: string;
  to?: string;
}

const toNum = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const toDay = (v: unknown) => String(v).slice(0, 10);
const toText = (v: unknown) => (v === null || v === undefined ? null : String(v));

/** Every selected plant's figures, worked out one plant at a time with the client's rules (om-billing.calc.ts). */
async function loadPlants(ctx: Ctx, q: BillingQuery): Promise<OmDetailResult> {
  return withTenant(T(ctx), async (tx) => {
    const asOf = q.to ?? todayIST();
    const from = q.from;

    // which plants this user may see, narrowed to the ones asked for
    const params: unknown[] = [ctx.tenantId];
    let where = 'tenant_id = $1';
    if (!ctx.isClientAdmin && !ctx.isManagement) {
      const ids = Object.keys(ctx.plantRoles);
      if (ids.length === 0) return { asOf, from: from ?? null, plants: [] };
      params.push(ids);
      where += ` AND id = ANY($${params.length})`;
    }
    const wanted = q.plantId ? [q.plantId] : q.plantIds;
    if (wanted) {
      params.push(wanted);
      where += ` AND id = ANY($${params.length})`;
    }
    const plants = await many<{ id: string; code: string; name: string; type: string; capacity_mld: string }>(
      tx,
      `SELECT id, code, name, type, capacity_mld FROM app.plants WHERE ${where} ORDER BY name`,
      params,
    );
    if (plants.length === 0) return { asOf, from: from ?? null, plants: [] };
    const ids = plants.map((p) => p.id);

    const billRows = await many<Record<string, unknown>>(
      tx,
      `SELECT ${BILL_COLS} FROM app.om_bills WHERE tenant_id = $1 AND plant_id = ANY($2)
        ORDER BY submission_date ASC, created_at ASC, id ASC`,
      [ctx.tenantId, ids],
    );
    const payRows = await many<Record<string, unknown>>(
      tx,
      `SELECT ${PAYMENT_COLS} FROM app.om_payments WHERE tenant_id = $1 AND plant_id = ANY($2)
        ORDER BY payment_date ASC, created_at ASC, id ASC`,
      [ctx.tenantId, ids],
    );

    const bills: CalcBill[] = billRows.map((r) => ({
      id: String(r.id),
      plantId: String(r.plantId),
      category: String(r.category) as OmCategory,
      serviceMonth: String(r.serviceMonth),
      serviceFrom: toDay(r.serviceFrom),
      serviceTo: toDay(r.serviceTo),
      submissionDate: toDay(r.submissionDate),
      dueDate: toDay(r.dueDate),
      fixedCharge: toNum(r.fixedCharge),
      variableCharge: toNum(r.variableCharge),
      beforeGst: toNum(r.beforeGst),
      gstRate: toNum(r.gstRate),
      gstAmount: toNum(r.gstAmount),
      totalAmount: toNum(r.totalAmount),
      penaltyDeduction: toNum(r.penaltyDeduction),
      sdDeduction: toNum(r.sdDeduction),
      withholdDeduction: toNum(r.withholdDeduction),
      withholdReleased: toNum(r.withholdReleased),
      statutoryDeduction: toNum(r.statutoryDeduction),
      otherDeduction: toNum(r.otherDeduction),
      shortCertified: toNum(r.shortCertified),
      certifiedAmount: r.certifiedAmount === null ? null : toNum(r.certifiedAmount),
      notes: toText(r.notes),
    }));
    const pays: CalcPayment[] = payRows.map((r) => ({
      id: String(r.id),
      plantId: String(r.plantId),
      category: String(r.category) as OmCategory,
      paymentDate: toDay(r.paymentDate),
      amount: toNum(r.amount),
      reference: toText(r.reference),
      notes: toText(r.notes),
    }));

    return {
      asOf,
      from: from ?? null,
      plants: plants.map((p) => ({
        plantId: p.id,
        plantName: p.name,
        plantCode: p.code,
        plantType: p.type,
        capacityMld: toNum(p.capacity_mld),
        ...computePlant(
          bills.filter((b) => b.plantId === p.id),
          pays.filter((y) => y.plantId === p.id),
          from,
          asOf,
        ),
      })),
    };
  });
}

/** The plant-wise popups: every selected plant's ledger, registers, outstanding bills and unbilled months. */
export function getDetail(ctx: Ctx, q: BillingQuery): Promise<OmDetailResult> {
  return loadPlants(ctx, q);
}

/** The two big cards and the 8 aging blocks: the selected plants added together. */
export async function getSummary(ctx: Ctx, q: BillingQuery): Promise<OmSummaryResult> {
  const { asOf, from, plants } = await loadPlants(ctx, q);
  const all = plants.map((p) => p.totals);
  const add = (f: (t: PlantTotals) => number) => all.reduce((a, t) => a + f(t), 0);
  const aging = emptyAging();
  for (const k of Object.keys(aging) as Array<keyof typeof aging>) aging[k] = add((t) => t.aging[k]);
  // the up-to-date card starts at the earliest bill of any selected plant
  const first = all
    .filter((t) => t.upToDate.firstSubmission)
    .sort((a, b) => String(a.upToDate.firstSubmission).localeCompare(String(b.upToDate.firstSubmission)))[0];
  return {
    asOf,
    from,
    gstRates: [...new Set(all.flatMap((t) => t.gstRates))].sort((a, b) => a - b),
    selectedPeriod: {
      totalBilled: add((t) => t.period.totalBilled),
      gstAmount: add((t) => t.period.gstAmount),
      certified: add((t) => t.period.certified),
      netPayable: add((t) => t.period.netPayable),
      received: add((t) => t.period.received),
      openingBalance: add((t) => t.period.openingBalance),
      closingBalance: add((t) => t.period.closingBalance),
      billCount: add((t) => t.period.billCount),
      receiptCount: add((t) => t.period.receiptCount),
    },
    upToDate: {
      from: first?.upToDate.from ?? null,
      totalBilled: add((t) => t.upToDate.totalBilled),
      gstAmount: add((t) => t.upToDate.gstAmount),
      received: add((t) => t.upToDate.received),
      netPayable: add((t) => t.upToDate.netPayable),
      balanceBeforeRefundable: add((t) => t.upToDate.balanceBeforeRefundable),
      refundableHeld: add((t) => t.upToDate.refundableHeld),
      withholdHeld: add((t) => t.upToDate.withholdHeld),
      balanceIncludingRefundable: add((t) => t.upToDate.balance),
      billCount: add((t) => t.upToDate.billCount),
      receiptCount: add((t) => t.upToDate.receiptCount),
    },
    aging,
  };
}

/** Ledger: bills and payments interleaved, ordered by date, with running balance. */
export async function getLedger(
  ctx: Ctx,
  q: { plantId?: string; from?: string; to?: string },
) {
  return withTenant(T(ctx), async (tx) => {
    let plantFilter = '';
    const params: unknown[] = [ctx.tenantId];
    let idx = 2;
    if (q.plantId) {
      plantFilter = ` AND plant_id = $${idx++}`;
      params.push(q.plantId);
    } else if (!ctx.isClientAdmin && !ctx.isManagement) {
      const ids = Object.keys(ctx.plantRoles);
      if (ids.length === 0) return [];
      plantFilter = ` AND plant_id = ANY($${idx++})`;
      params.push(ids);
    }

    let dateFilter = '';
    if (q.from) { dateFilter += ` AND d >= $${idx++}`; params.push(q.from); }
    if (q.to) { dateFilter += ` AND d <= $${idx++}`; params.push(q.to); }

    const rows = await many<{
      type: string; d: string; description: string;
      billed: string | null; received: string | null;
      plant_name: string;
    }>(tx, `
      SELECT * FROM (
        SELECT
          'bill' AS type,
          b.submission_date AS d,
          'Bill for ' || b.service_month AS description,
          (b.total_amount - (b.statutory_deduction + b.sd_deduction + b.penalty_deduction + b.withhold_deduction + b.other_deduction) + b.withhold_released)::text AS billed,
          NULL AS received,
          p.name AS plant_name
        FROM app.om_bills b JOIN app.plants p ON p.id = b.plant_id AND p.tenant_id = b.tenant_id
        WHERE b.tenant_id = $1 ${plantFilter}

        UNION ALL

        SELECT
          'payment' AS type,
          py.payment_date AS d,
          coalesce('Payment ' || py.reference, 'Payment') AS description,
          NULL AS billed,
          py.amount::text AS received,
          p.name AS plant_name
        FROM app.om_payments py JOIN app.plants p ON p.id = py.plant_id AND p.tenant_id = py.tenant_id
        WHERE py.tenant_id = $1 ${plantFilter}
      ) sub
      WHERE 1=1 ${dateFilter}
      ORDER BY d ASC, type DESC
    `, params);

    // Compute running balance
    let balance = 0;
    return rows.map((r) => {
      const billed = r.billed ? +r.billed : 0;
      const received = r.received ? +r.received : 0;
      balance += billed - received;
      return {
        type: r.type,
        date: r.d,
        description: r.description,
        billed: billed || null,
        received: received || null,
        balance,
        plantName: r.plant_name,
      };
    });
  });
}
