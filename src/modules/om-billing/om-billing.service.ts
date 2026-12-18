import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { exec, many, maybeOne, one } from '../../db/sql';
import { withTenant, type Tx } from '../../db/tenant';
import { tenantTx } from '../../lib/context';
import { notFound } from '../../lib/errors';
import type { RequestMeta } from '../../lib/request-meta';
import type { ClientCtx } from '../../types/express';
import { clientActor, diff, writeAudit } from '../audit/audit.service';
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
  id, plant_id AS "plantId", service_month AS "serviceMonth",
  submission_date AS "submissionDate", due_date AS "dueDate",
  fixed_charge AS "fixedCharge", variable_charge AS "variableCharge",
  before_gst AS "beforeGst", gst_rate AS "gstRate", gst_amount AS "gstAmount",
  total_amount AS "totalAmount",
  penalty_deduction AS "penaltyDeduction", sd_deduction AS "sdDeduction",
  withhold_deduction AS "withholdDeduction", withhold_released AS "withholdReleased",
  statutory_deduction AS "statutoryDeduction", other_deduction AS "otherDeduction",
  certified_amount AS "certifiedAmount",
  notes, created_at AS "createdAt", updated_at AS "updatedAt"`;

const PAYMENT_COLS = `
  id, plant_id AS "plantId",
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

export async function createBill(ctx: Ctx, b: z.infer<typeof omBillCreateBody>, meta: RequestMeta) {
  const id = randomUUID();
  const beforeGst = b.fixedCharge + b.variableCharge;
  const gstAmount = Math.round(beforeGst * b.gstRate * 100) / 100;
  const totalAmount = beforeGst + gstAmount;
  const certifiedAmount =
    totalAmount
    - (b.sdDeduction ?? 0)
    - (b.penaltyDeduction ?? 0)
    - (b.withholdDeduction ?? 0)
    - (b.statutoryDeduction ?? 0)
    - (b.otherDeduction ?? 0)
    + (b.withholdReleased ?? 0);
  const dueDate = addDays(b.submissionDate, DEFAULT_DUE_DAYS);

  return withTenant(T(ctx), async (tx) => {
    await tx.query(
      `INSERT INTO app.om_bills (
        id, tenant_id, plant_id, service_month, submission_date, due_date,
        fixed_charge, variable_charge, before_gst, gst_rate, gst_amount, total_amount,
        penalty_deduction, sd_deduction, withhold_deduction, withhold_released,
        statutory_deduction, other_deduction, certified_amount,
        notes, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [
        id, ctx.tenantId, b.plantId, b.serviceMonth, b.submissionDate, dueDate,
        b.fixedCharge, b.variableCharge, beforeGst, b.gstRate, gstAmount, totalAmount,
        b.penaltyDeduction ?? 0, b.sdDeduction ?? 0, b.withholdDeduction ?? 0, b.withholdReleased ?? 0,
        b.statutoryDeduction ?? 0, b.otherDeduction ?? 0, certifiedAmount,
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
    const fixed = patch.fixedCharge ?? (before.fixedCharge as number);
    const variable = patch.variableCharge ?? (before.variableCharge as number);
    const rate = patch.gstRate ?? (before.gstRate as number);
    const beforeGst = fixed + variable;
    const gstAmount = Math.round(beforeGst * rate * 100) / 100;
    const totalAmount = beforeGst + gstAmount;
    const sd = patch.sdDeduction ?? (before.sdDeduction as number);
    const penalty = patch.penaltyDeduction ?? (before.penaltyDeduction as number);
    const withhold = patch.withholdDeduction ?? (before.withholdDeduction as number);
    const released = patch.withholdReleased ?? (before.withholdReleased as number);
    const statutory = patch.statutoryDeduction ?? (before.statutoryDeduction as number);
    const other = patch.otherDeduction ?? (before.otherDeduction as number);
    const certifiedAmount = totalAmount - sd - penalty - withhold - statutory - other + released;
    const submissionDate = patch.submissionDate ?? (before.submissionDate as string);
    const dueDate = addDays(submissionDate, DEFAULT_DUE_DAYS);

    await tx.query(
      `UPDATE app.om_bills SET
        service_month = $3, submission_date = $4, due_date = $5,
        fixed_charge = $6, variable_charge = $7, before_gst = $8, gst_rate = $9, gst_amount = $10, total_amount = $11,
        penalty_deduction = $12, sd_deduction = $13, withhold_deduction = $14, withhold_released = $15,
        statutory_deduction = $16, other_deduction = $17, certified_amount = $18,
        notes = $19, updated_at = now()
       WHERE tenant_id = $1 AND id = $2`,
      [
        ctx.tenantId, id,
        patch.serviceMonth ?? before.serviceMonth, submissionDate, dueDate,
        fixed, variable, beforeGst, rate, gstAmount, totalAmount,
        penalty, sd, withhold, released, statutory, other, certifiedAmount,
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
      `INSERT INTO app.om_payments (id, tenant_id, plant_id, payment_date, amount, reference, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, ctx.tenantId, b.plantId, b.paymentDate, b.amount, b.reference ?? null, b.notes ?? null, ctx.userId],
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
        payment_date = $3, amount = $4, reference = $5, notes = $6, updated_at = now()
       WHERE tenant_id = $1 AND id = $2`,
      [
        ctx.tenantId, id,
        patch.paymentDate ?? before.paymentDate,
        patch.amount ?? before.amount,
        patch.reference !== undefined ? (patch.reference ?? null) : before.reference,
        patch.notes !== undefined ? (patch.notes ?? null) : before.notes,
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

/* ------------------------------------------------------------------ summary / aging */

export interface OmSummaryResult {
  /** Selected period card */
  selectedPeriod: {
    openingBalance: number;
    billed: number;        // total_amount − penalty for each bill in the period
    received: number;
    closingBalance: number;
  };
  /** Up-to-date card */
  upToDate: {
    totalBilled: number;
    totalPenalty: number;
    totalReceived: number;
    balanceBeforeRefundable: number;
    sdHeld: number;
    withholdHeld: number;
    balanceIncludingRefundable: number;
  };
  /** 8 aging blocks */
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
  /** Plant-wise breakdown (only for Client Admin) */
  plantBreakdown: Array<{
    plantId: string;
    plantName: string;
    plantCode: string;
    totalBilled: number;
    totalReceived: number;
    balance: number;
    due: number;
    overdue: number;
  }>;
}

export async function getSummary(
  ctx: Ctx,
  q: { plantId?: string; from?: string; to?: string },
): Promise<OmSummaryResult> {
  return withTenant(T(ctx), async (tx) => {
    // Determine which plants this user can see
    let plantFilter = '';
    const baseParams: unknown[] = [ctx.tenantId];
    let idx = 2;
    if (q.plantId) {
      plantFilter = ` AND plant_id = $${idx++}`;
      baseParams.push(q.plantId);
    } else if (!ctx.isClientAdmin && !ctx.isManagement) {
      const ids = Object.keys(ctx.plantRoles);
      if (ids.length === 0) return emptySummary();
      plantFilter = ` AND plant_id = ANY($${idx++})`;
      baseParams.push(ids);
    }

    const today = new Date().toISOString().slice(0, 10);

    // ---- Up-to-date totals ----
    const utd = await one<{
      total_billed: string; total_penalty: string; total_received: string;
      sd_held: string; withhold_held: string;
    }>(tx, `
      SELECT
        coalesce((SELECT sum(total_amount) FROM app.om_bills WHERE tenant_id = $1 ${plantFilter}), 0) AS total_billed,
        coalesce((SELECT sum(penalty_deduction) FROM app.om_bills WHERE tenant_id = $1 ${plantFilter}), 0) AS total_penalty,
        coalesce((SELECT sum(amount) FROM app.om_payments WHERE tenant_id = $1 ${plantFilter}), 0) AS total_received,
        coalesce((SELECT sum(sd_deduction) FROM app.om_bills WHERE tenant_id = $1 ${plantFilter}), 0) AS sd_held,
        coalesce((SELECT sum(withhold_deduction - withhold_released) FROM app.om_bills WHERE tenant_id = $1 ${plantFilter}), 0) AS withhold_held
    `, baseParams);

    const totalBilled = +utd.total_billed;
    const totalPenalty = +utd.total_penalty;
    const totalReceived = +utd.total_received;
    const sdHeld = +utd.sd_held;
    const withholdHeld = +utd.withhold_held;
    const balanceIncludingRefundable = totalBilled - totalPenalty - totalReceived;
    const balanceBeforeRefundable = balanceIncludingRefundable - sdHeld - withholdHeld;

    // ---- Selected period ----
    let periodBilled = 0, periodReceived = 0, openingBilled = 0, openingReceived = 0;
    if (q.from && q.to) {
      const sp = await one<{ billed: string; received: string; opening_billed: string; opening_received: string }>(tx, `
        SELECT
          coalesce((SELECT sum(total_amount - penalty_deduction) FROM app.om_bills WHERE tenant_id = $1 ${plantFilter} AND submission_date >= $${idx} AND submission_date <= $${idx + 1}), 0) AS billed,
          coalesce((SELECT sum(amount) FROM app.om_payments WHERE tenant_id = $1 ${plantFilter} AND payment_date >= $${idx} AND payment_date <= $${idx + 1}), 0) AS received,
          coalesce((SELECT sum(total_amount - penalty_deduction) FROM app.om_bills WHERE tenant_id = $1 ${plantFilter} AND submission_date < $${idx}), 0) AS opening_billed,
          coalesce((SELECT sum(amount) FROM app.om_payments WHERE tenant_id = $1 ${plantFilter} AND payment_date < $${idx}), 0) AS opening_received
      `, [...baseParams, q.from, q.to]);
      periodBilled = +sp.billed;
      periodReceived = +sp.received;
      openingBilled = +sp.opening_billed;
      openingReceived = +sp.opening_received;
    }
    const openingBalance = openingBilled - openingReceived;
    const closingBalance = openingBalance + periodBilled - periodReceived;

    // ---- Aging ----
    // All bills, compute balance per bill (FIFO). Pull all bills + payments for this tenant/filter.
    const bills = await many<{
      id: string; plant_id: string; total_amount: string; penalty_deduction: string;
      due_date: string; submission_date: string;
    }>(tx, `
      SELECT id, plant_id, total_amount, penalty_deduction, due_date, submission_date
        FROM app.om_bills WHERE tenant_id = $1 ${plantFilter}
       ORDER BY due_date ASC, submission_date ASC
    `, baseParams);

    const payments = await many<{ plant_id: string; amount: string }>(tx, `
      SELECT plant_id, amount FROM app.om_payments WHERE tenant_id = $1 ${plantFilter}
       ORDER BY payment_date ASC, created_at ASC
    `, baseParams);

    // FIFO per plant: group payments and bills by plant, subtract oldest first
    const payByPlant = new Map<string, number>();
    for (const p of payments) {
      payByPlant.set(p.plant_id, (payByPlant.get(p.plant_id) ?? 0) + +p.amount);
    }

    const aging = { due: 0, notDue: 0, notSubmitted: 0, overdue_0_90: 0, overdue_91_180: 0, overdue_181_270: 0, overdue_271_365: 0, overdue_beyond_365: 0 };
    // Track per-plant balances for the breakdown
    const plantStats = new Map<string, { totalBilled: number; totalReceived: number; due: number; overdue: number }>();

    for (const b of bills) {
      const pid = b.plant_id;
      if (!plantStats.has(pid)) plantStats.set(pid, { totalBilled: 0, totalReceived: 0, due: 0, overdue: 0 });
      const ps = plantStats.get(pid)!;
      const debit = +b.total_amount - +b.penalty_deduction; // amount the owner actually has to pay for this bill
      ps.totalBilled += +b.total_amount;
    }
    // Apply payments FIFO per plant to compute pending per bill
    const billPending: Array<{ pending: number; dueDate: string; plantId: string }> = [];
    const remaining = new Map<string, number>(payByPlant);

    for (const b of bills) {
      const pid = b.plant_id;
      const debit = +b.total_amount - +b.penalty_deduction;
      let rem = remaining.get(pid) ?? 0;
      let pending: number;
      if (rem >= debit) {
        pending = 0;
        remaining.set(pid, rem - debit);
      } else {
        pending = debit - rem;
        remaining.set(pid, 0);
      }
      billPending.push({ pending, dueDate: b.due_date, plantId: pid });
    }

    // Classify each bill's pending amount into aging buckets
    const todayMs = new Date(`${today}T00:00:00`).getTime();
    for (const bp of billPending) {
      if (bp.pending <= 0) continue;
      const dueMs = new Date(`${bp.dueDate}T00:00:00`).getTime();
      const daysLate = Math.floor((todayMs - dueMs) / 86_400_000);

      if (!plantStats.has(bp.plantId)) plantStats.set(bp.plantId, { totalBilled: 0, totalReceived: 0, due: 0, overdue: 0 });
      const ps = plantStats.get(bp.plantId)!;

      if (daysLate < 0) {
        // Not yet due
        aging.notDue += bp.pending;
      } else if (daysLate <= 90) {
        aging.overdue_0_90 += bp.pending;
        aging.due += bp.pending;
        ps.due += bp.pending;
        ps.overdue += bp.pending;
      } else if (daysLate <= 180) {
        aging.overdue_91_180 += bp.pending;
        aging.due += bp.pending;
        ps.due += bp.pending;
        ps.overdue += bp.pending;
      } else if (daysLate <= 270) {
        aging.overdue_181_270 += bp.pending;
        aging.due += bp.pending;
        ps.due += bp.pending;
        ps.overdue += bp.pending;
      } else if (daysLate <= 365) {
        aging.overdue_271_365 += bp.pending;
        aging.due += bp.pending;
        ps.due += bp.pending;
        ps.overdue += bp.pending;
      } else {
        aging.overdue_beyond_365 += bp.pending;
        aging.due += bp.pending;
        ps.due += bp.pending;
        ps.overdue += bp.pending;
      }
    }

    // "Not Submitted" estimation: months without bills, valued at latest bill amount
    // (we skip this for now — requires contract/plant start date logic to be decided)

    // ---- Plant breakdown (Client Admin only) ----
    let plantBreakdown: OmSummaryResult['plantBreakdown'] = [];
    if (ctx.isClientAdmin || ctx.isManagement) {
      const plants = await many<{ id: string; name: string; code: string }>(tx,
        `SELECT id, name, code FROM app.plants WHERE tenant_id = $1 ORDER BY name`, [ctx.tenantId]);
      // Add received totals per plant
      for (const p of payments) {
        if (!plantStats.has(p.plant_id)) plantStats.set(p.plant_id, { totalBilled: 0, totalReceived: 0, due: 0, overdue: 0 });
        plantStats.get(p.plant_id)!.totalReceived += +p.amount;
      }
      plantBreakdown = plants.map((p) => {
        const s = plantStats.get(p.id) ?? { totalBilled: 0, totalReceived: 0, due: 0, overdue: 0 };
        return {
          plantId: p.id, plantName: p.name, plantCode: p.code,
          totalBilled: s.totalBilled, totalReceived: s.totalReceived,
          balance: s.totalBilled - s.totalReceived,
          due: s.due, overdue: s.overdue,
        };
      });
    }

    return {
      selectedPeriod: { openingBalance, billed: periodBilled, received: periodReceived, closingBalance },
      upToDate: { totalBilled, totalPenalty, totalReceived, balanceBeforeRefundable, sdHeld, withholdHeld, balanceIncludingRefundable },
      aging,
      plantBreakdown,
    };
  });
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
          (b.total_amount - b.penalty_deduction)::text AS billed,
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

function emptySummary(): OmSummaryResult {
  return {
    selectedPeriod: { openingBalance: 0, billed: 0, received: 0, closingBalance: 0 },
    upToDate: { totalBilled: 0, totalPenalty: 0, totalReceived: 0, balanceBeforeRefundable: 0, sdHeld: 0, withholdHeld: 0, balanceIncludingRefundable: 0 },
    aging: { due: 0, notDue: 0, notSubmitted: 0, overdue_0_90: 0, overdue_91_180: 0, overdue_181_270: 0, overdue_271_365: 0, overdue_beyond_365: 0 },
    plantBreakdown: [],
  };
}
