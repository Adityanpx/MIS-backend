import { exec, many, maybeOne, one } from '../../db/sql';
import { withTenant, type Tx } from '../../db/tenant';
import { tenantTx } from '../../lib/context';
import { addDays, todayIST } from '../../lib/dates';
import { conflict, notFound, unprocessable } from '../../lib/errors';
import type { RequestMeta } from '../../lib/request-meta';
import type * as m from '../../shared/schemas/maintenance';
import type { ClientCtx, PlantCtx } from '../../types/express';
import { clientActor, writeAudit } from '../audit/audit.service';
import { sendInBackground } from '../notifications/email.service';
import { notify, plantRecipients } from '../notifications/notify.service';
import { bumpVersions, markPdfsStale } from '../settings/versions';
import { PM_SOURCE_PLAN } from './pm-source';

type Ctx = ClientCtx;

/** timestamptz -> 'YYYY-MM-DDTHH:MM' in plant time, and back. */
const local = (col: string) => `to_char(${col} AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI')`;
const instant = (v: string | null | undefined) => (v ? `${v}:00+05:30` : null);

/** Every maintenance write: one transaction, one audit row, one data-version bump. */
async function write<T>(
  ctx: Ctx, plant: PlantCtx, meta: RequestMeta, action: string, entity: string, after: unknown,
  fn: (tx: Tx) => Promise<{ id: string; result?: T }>,
) {
  return withTenant(tenantTx(ctx), async (tx) => {
    const r = await fn(tx);
    await writeAudit(tx, clientActor(ctx), { action, entity, entityId: r.id, after }, meta);
    await bumpVersions(tx, ctx.tenantId, plant.id, 'data');
    return { id: r.id, result: r.result };
  });
}

/** Human numbers (BD-0001, ACT-0001, EQREQ-0001) run per company; the lock stops two saves sharing one. */
async function nextNumber(tx: Tx, ctx: Ctx, table: 'breakdowns' | 'breakdown_actions' | 'equipment_requests') {
  await exec(tx, 'SELECT pg_advisory_xact_lock(hashtext($1))', [`${ctx.tenantId}:${table}`]);
  const r = await one<{ n: number }>(tx, `SELECT coalesce(max(number), 0) + 1 AS n FROM app.${table} WHERE tenant_id = $1`, [ctx.tenantId]);
  return Number(r.n);
}

/* ==================================================================== read: everything the overview needs */

export async function getMaintenance(ctx: Ctx) {
  return withTenant(tenantTx(ctx), async (tx) => {
    const all = ctx.isClientAdmin || ctx.isManagement;
    const plants = await many<{ id: string; name: string; code: string }>(tx,
      `SELECT id, name, code FROM app.plants WHERE tenant_id = $1 AND ($2::boolean OR id = ANY($3::uuid[])) ORDER BY name`,
      [ctx.tenantId, all, Object.keys(ctx.plantRoles)]);
    const p = [ctx.tenantId, plants.map((x) => x.id)];
    const scope = 'tenant_id = $1 AND plant_id = ANY($2::uuid[])';

    const equipment = await many(tx, `
      SELECT id, plant_id AS "plantId", category AS type, tag, coalesce(serial_no, '') AS serial,
             coalesce(area, '') AS area, criticality
        FROM app.equipment WHERE ${scope} AND is_active ORDER BY category, tag`, p);
    const breakdowns = await many(tx, `
      SELECT id, plant_id AS "plantId", equipment_id AS "equipmentId", number, ${local('started_at')} AS "startedAt",
             status, priority, coalesce(cause_category, 'other') AS category, impact, work_order AS "workOrder",
             contractor, ${local('repair_started_at')} AS "repairStartedAt",
             ${local('repair_finished_at')} AS "repairFinishedAt", ${local('restored_at')} AS "restoredAt",
             root_cause AS "rootCause", corrective_action AS "repairPerformed", parts_cost::float8 AS "partsCost",
             labour_cost::float8 AS "labourCost", other_cost::float8 AS "otherCost"
        FROM app.breakdowns WHERE ${scope} ORDER BY started_at DESC`, p);
    const actions = await many(tx, `
      SELECT id, plant_id AS "plantId", breakdown_id AS "breakdownId", number, description, owner,
             due_date AS "dueDate", status, action_type AS type, completed_on AS "completedOn"
        FROM app.breakdown_actions WHERE ${scope} ORDER BY due_date`, p);
    const requests = await many(tx, `
      SELECT id, plant_id AS "plantId", equipment_id AS "equipmentId", number, before_data AS before,
             proposed_data AS proposed, requester, reason, status, decided_by AS "decidedBy"
        FROM app.equipment_requests WHERE ${scope} ORDER BY number DESC`, p);
    const pmTasks = await many(tx, `
      SELECT id, plant_id AS "plantId", seq::int AS seq, equipment_name AS "equipmentName", equipment_tag AS "equipmentTag",
             part, action, frequency, owner, first_due AS "firstDue"
        FROM app.pm_tasks WHERE ${scope} ORDER BY seq`, p);
    const pmUpdates = await many(tx, `
      SELECT u.task_id AS "taskId", u.due_date AS due, u.status, u.completed_on AS "completedOn", u.owner, u.notes
        FROM app.pm_updates u JOIN app.pm_tasks t ON t.tenant_id = u.tenant_id AND t.id = u.task_id
       WHERE u.tenant_id = $1 AND t.plant_id = ANY($2::uuid[])`, p);
    return { plants, equipment, breakdowns, actions, requests, pmTasks, pmUpdates };
  });
}

/* ==================================================================== equipment register */

async function assertUnique(tx: Tx, ctx: Ctx, plant: PlantCtx, b: m.EquipmentInput, exceptId: string | null) {
  const clash = await maybeOne<{ by_tag: boolean }>(tx, `
    SELECT (plant_id = $2 AND upper(tag) = upper($3)) AS by_tag FROM app.equipment
     WHERE tenant_id = $1 AND ($5::uuid IS NULL OR id <> $5)
       AND ((plant_id = $2 AND upper(tag) = upper($3)) OR upper(serial_no) = upper($4))
     ORDER BY 1 DESC LIMIT 1`, [ctx.tenantId, plant.id, b.tag, b.serial, exceptId]);
  if (!clash) return;
  if (clash.by_tag) throw conflict('TAG_TAKEN', 'Equipment Tag Number already exists in this plant.');
  throw conflict('SERIAL_TAKEN', 'Equipment Serial Number is already registered.');
}

async function loadEquipment(tx: Tx, ctx: Ctx, plant: PlantCtx, id: string) {
  const r = await maybeOne<m.EquipmentInput>(tx, `
    SELECT category AS type, tag, coalesce(serial_no, '') AS serial, coalesce(area, '') AS area, criticality
      FROM app.equipment WHERE tenant_id = $1 AND plant_id = $2 AND id = $3 AND is_active FOR UPDATE`,
    [ctx.tenantId, plant.id, id]);
  if (!r) throw notFound('Equipment');
  return r;
}

async function saveEquipment(tx: Tx, ctx: Ctx, plant: PlantCtx, id: string, b: m.EquipmentInput) {
  await assertUnique(tx, ctx, plant, b, id);
  await exec(tx, `UPDATE app.equipment SET name = $4, category = $4, tag = $5, serial_no = $6, area = $7,
      criticality = $8, updated_at = now(), updated_by = $9 WHERE tenant_id = $1 AND plant_id = $2 AND id = $3`,
    [ctx.tenantId, plant.id, id, b.type, b.tag, b.serial, b.area, b.criticality, ctx.userId]);
  await markPdfsStale(tx, ctx.tenantId, plant.id, plant.misStart, 'equipment_changed');
}

async function insertEquipment(tx: Tx, ctx: Ctx, plant: PlantCtx, b: m.EquipmentInput) {
  await assertUnique(tx, ctx, plant, b, null);
  return one<{ id: string }>(tx, `
    INSERT INTO app.equipment (tenant_id, plant_id, code, name, category, tag, serial_no, area, criticality, created_by)
    VALUES ($1,$2,'EQ-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)),$3,$3,$4,$5,$6,$7,$8)
    RETURNING id`,
    [ctx.tenantId, plant.id, b.type, b.tag, b.serial, b.area, b.criticality, ctx.userId]);
}

export async function createEquipment(ctx: Ctx, plant: PlantCtx, b: m.EquipmentInput, meta: RequestMeta) {
  return write(ctx, plant, meta, 'equipment.create', 'equipment', b, (tx) => insertEquipment(tx, ctx, plant, b));
}

/** All units or none: a duplicate tag or serial anywhere in the list saves nothing. */
export async function createEquipmentBatch(ctx: Ctx, plant: PlantCtx, b: m.EquipmentBatchInput, meta: RequestMeta) {
  return write(ctx, plant, meta, 'equipment.batch_create', 'equipment', b, async (tx) => {
    let id = '';
    for (const unit of b.units) id = (await insertEquipment(tx, ctx, plant, { type: b.type, ...unit })).id;
    return { id };
  });
}

export async function updateEquipment(ctx: Ctx, plant: PlantCtx, id: string, b: m.EquipmentInput, meta: RequestMeta) {
  return write(ctx, plant, meta, 'equipment.update', 'equipment', b, async (tx) => {
    await loadEquipment(tx, ctx, plant, id);
    await saveEquipment(tx, ctx, plant, id, b);
    return { id };
  });
}

export async function requestEquipmentEdit(
  ctx: Ctx, plant: PlantCtx, equipmentId: string, body: m.EquipmentInput & { requester: string; reason: string }, meta: RequestMeta,
) {
  const { requester, reason, ...proposed } = body;
  return write(ctx, plant, meta, 'equipment.edit_requested', 'equipment_request', body, async (tx) => {
    const before = await loadEquipment(tx, ctx, plant, equipmentId);
    await assertUnique(tx, ctx, plant, proposed, equipmentId);
    const number = await nextNumber(tx, ctx, 'equipment_requests');
    return one<{ id: string }>(tx, `
      INSERT INTO app.equipment_requests (tenant_id, plant_id, equipment_id, number, before_data, proposed_data, requester, reason, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [ctx.tenantId, plant.id, equipmentId, number, JSON.stringify(before), JSON.stringify(proposed), requester, reason, ctx.userId]);
  });
}

export async function decideEquipmentRequest(
  ctx: Ctx, plant: PlantCtx, id: string, b: { decision: 'approved' | 'rejected'; admin: string }, meta: RequestMeta,
) {
  return write(ctx, plant, meta, `equipment.edit_${b.decision}`, 'equipment_request', b, async (tx) => {
    const r = await maybeOne<{ equipment_id: string; status: string; before_data: m.EquipmentInput; proposed_data: m.EquipmentInput }>(tx,
      `SELECT equipment_id, status, before_data, proposed_data FROM app.equipment_requests
        WHERE tenant_id = $1 AND plant_id = $2 AND id = $3 FOR UPDATE`, [ctx.tenantId, plant.id, id]);
    if (!r) throw notFound('Request');
    if (r.status !== 'pending') throw conflict('REQUEST_NOT_PENDING', 'This request is no longer pending.');
    if (b.decision === 'approved') {
      const current = await loadEquipment(tx, ctx, plant, r.equipment_id);
      const changed = (Object.keys(current) as Array<keyof m.EquipmentInput>).some((k) => current[k] !== r.before_data[k]);
      if (changed) throw conflict('RECORD_CHANGED', 'The registered record has changed. Submit a fresh request.');
      await saveEquipment(tx, ctx, plant, r.equipment_id, r.proposed_data);
    }
    await exec(tx, `UPDATE app.equipment_requests SET status = $3, decided_by = $4, decided_at = now()
       WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, id, b.decision, b.admin]);
    return { id };
  });
}

/* ==================================================================== breakdowns */

const CLOSED = ['completed', 'closed'];

function checkTimes(b: m.BreakdownInput) {
  if (CLOSED.includes(b.status) && !b.restoredAt) {
    throw unprocessable('RESTORED_REQUIRED', 'Enter the restoration date and time before closing.');
  }
  const { startedAt: start, repairStartedAt: from, repairFinishedAt: to, restoredAt: restored } = b;
  if ((restored && restored < start) || (from && from < start) || (to && (!from || to < from)) || (restored && to && to > restored)) {
    throw unprocessable('BAD_TIME_ORDER', 'Check the order of failure, repair and restoration times.');
  }
  if (new Date(instant(start)!).getTime() > Date.now() + 60_000) {
    throw unprocessable('FUTURE_START', 'Failure start cannot be in the future.');
  }
}

const breakdownValues = (b: m.BreakdownInput) => [
  b.equipmentId, instant(b.startedAt), b.status, b.priority, b.category, b.impact, b.workOrder || null, b.contractor || null,
  instant(b.repairStartedAt), instant(b.repairFinishedAt), instant(b.restoredAt), b.rootCause || null,
  b.repairPerformed || null, b.partsCost, b.labourCost, b.otherCost, b.partsCost + b.labourCost + b.otherCost,
];
const BREAKDOWN_FIELDS = ['equipment_id', 'started_at', 'status', 'priority', 'cause_category', 'impact', 'work_order',
  'contractor', 'repair_started_at', 'repair_finished_at', 'restored_at', 'root_cause', 'corrective_action', 'parts_cost',
  'labour_cost', 'other_cost', 'cost'];

async function addTrail(tx: Tx, ctx: Ctx, id: string, kind: 'created' | 'status' | 'corrected', status: string) {
  await exec(tx, `INSERT INTO app.breakdown_updates (tenant_id, breakdown_id, user_id, kind, status_after)
     VALUES ($1,$2,$3,$4,$5)`, [ctx.tenantId, id, ctx.userId, kind, status]);
}

export async function createBreakdown(ctx: Ctx, plant: PlantCtx, b: m.BreakdownInput, meta: RequestMeta) {
  checkTimes(b);
  const outbox: Array<string | null> = [];
  const r = await write(ctx, plant, meta, 'breakdown.create', 'breakdown', b, async (tx) => {
    const equipment = await loadEquipment(tx, ctx, plant, b.equipmentId);
    const number = await nextNumber(tx, ctx, 'breakdowns');
    const params = [ctx.tenantId, plant.id, number, ctx.userId, ...breakdownValues(b)];
    const row = await one<{ id: string }>(tx, `
      INSERT INTO app.breakdowns (tenant_id, plant_id, number, created_by, ${BREAKDOWN_FIELDS.join(', ')})
      VALUES (${params.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, params);
    await addTrail(tx, ctx, row.id, 'created', b.status);
    await markPdfsStale(tx, ctx.tenantId, plant.id, b.startedAt.slice(0, 10), 'breakdown_changed');
    if (b.priority === 'critical' || equipment.criticality === 'critical') {
      outbox.push(...await notify(tx, {
        tenantId: ctx.tenantId, to: await plantRecipients(tx, ctx.tenantId, plant.id, ['client_admin', 'editor']),
        code: 'N-O11', critical: true, email: true,
        title: `${plant.name}: CRITICAL breakdown — ${equipment.tag}`, body: `${equipment.type} failed.`, link: '/',
      }));
    }
    return row;
  });
  sendInBackground(outbox);
  return r;
}

export async function updateBreakdown(ctx: Ctx, plant: PlantCtx, id: string, b: m.BreakdownInput, meta: RequestMeta) {
  checkTimes(b);
  return write(ctx, plant, meta, 'breakdown.update', 'breakdown', b, async (tx) => {
    const before = await maybeOne<{ status: string; started_on: string }>(tx,
      `SELECT status, (started_at AT TIME ZONE 'Asia/Kolkata')::date AS started_on FROM app.breakdowns
        WHERE tenant_id = $1 AND plant_id = $2 AND id = $3 FOR UPDATE`, [ctx.tenantId, plant.id, id]);
    if (!before) throw notFound('Breakdown');
    await loadEquipment(tx, ctx, plant, b.equipmentId);
    await exec(tx, `UPDATE app.breakdowns SET ${BREAKDOWN_FIELDS.map((f, i) => `${f} = $${i + 5}`).join(', ')},
        updated_at = now(), updated_by = $4 WHERE tenant_id = $1 AND plant_id = $2 AND id = $3`,
      [ctx.tenantId, plant.id, id, ctx.userId, ...breakdownValues(b)]);
    await addTrail(tx, ctx, id, before.status === b.status ? 'corrected' : 'status', b.status);
    // Closing the incident completes whatever follow-up is still open on it.
    if (CLOSED.includes(b.status)) {
      await exec(tx, `UPDATE app.breakdown_actions SET status = 'completed', completed_on = $4, updated_at = now(), updated_by = $5
          WHERE tenant_id = $1 AND plant_id = $2 AND breakdown_id = $3 AND status NOT IN ('completed', 'cancelled')`,
        [ctx.tenantId, plant.id, id, todayIST(), ctx.userId]);
    }
    const startedOn = b.startedAt.slice(0, 10);
    await markPdfsStale(tx, ctx.tenantId, plant.id, before.started_on < startedOn ? before.started_on : startedOn, 'breakdown_changed');
    return { id };
  });
}

/* ==================================================================== follow-up actions */

const completedOn = (b: m.ActionInput) => (b.status === 'completed' ? (b.completedOn ?? todayIST()) : (b.completedOn ?? null));

/** A closed incident takes no open follow-up. The row lock keeps it from closing underneath the write. */
async function assertIncidentOpen(tx: Tx, ctx: Ctx, plant: PlantCtx, breakdownId: string, b: m.ActionInput) {
  const found = await maybeOne<{ status: string }>(tx,
    'SELECT status FROM app.breakdowns WHERE tenant_id = $1 AND plant_id = $2 AND id = $3 FOR UPDATE',
    [ctx.tenantId, plant.id, breakdownId]);
  if (!found) throw notFound('Breakdown');
  if (CLOSED.includes(found.status) && b.status !== 'completed' && b.status !== 'cancelled') {
    throw conflict('INCIDENT_CLOSED', 'Reopen the incident before adding or reopening follow-up actions.');
  }
}

export async function createAction(ctx: Ctx, plant: PlantCtx, breakdownId: string, b: m.ActionInput, meta: RequestMeta) {
  return write(ctx, plant, meta, 'breakdown_action.create', 'breakdown_action', b, async (tx) => {
    await assertIncidentOpen(tx, ctx, plant, breakdownId, b);
    const number = await nextNumber(tx, ctx, 'breakdown_actions');
    return one<{ id: string }>(tx, `
      INSERT INTO app.breakdown_actions (tenant_id, plant_id, breakdown_id, number, description, owner, due_date, status,
                                         action_type, completed_on, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [ctx.tenantId, plant.id, breakdownId, number, b.description, b.owner, b.dueDate, b.status, b.type, completedOn(b), ctx.userId]);
  });
}

export async function updateAction(ctx: Ctx, plant: PlantCtx, id: string, b: m.ActionInput, meta: RequestMeta) {
  return write(ctx, plant, meta, 'breakdown_action.update', 'breakdown_action', b, async (tx) => {
    const found = await maybeOne<{ breakdown_id: string }>(tx,
      'SELECT breakdown_id FROM app.breakdown_actions WHERE tenant_id = $1 AND plant_id = $2 AND id = $3',
      [ctx.tenantId, plant.id, id]);
    if (!found) throw notFound('Action');
    await assertIncidentOpen(tx, ctx, plant, found.breakdown_id, b);
    await exec(tx, `UPDATE app.breakdown_actions SET description = $4, owner = $5, due_date = $6, status = $7,
        action_type = $8, completed_on = $9, updated_at = now(), updated_by = $10
       WHERE tenant_id = $1 AND plant_id = $2 AND id = $3`,
      [ctx.tenantId, plant.id, id, b.description, b.owner, b.dueDate, b.status, b.type, completedOn(b), ctx.userId]);
    return { id };
  });
}

/* ==================================================================== preventive maintenance */

export async function createPmEquipment(ctx: Ctx, plant: PlantCtx, b: m.PmEquipmentInput, meta: RequestMeta) {
  return write(ctx, plant, meta, 'pm.equipment_added', 'pm_task', b, async (tx) => {
    let id = '';
    for (const a of b.actions) {
      const row = await one<{ id: string }>(tx, `
        INSERT INTO app.pm_tasks (tenant_id, plant_id, equipment_name, equipment_tag, part, action, frequency, owner, first_due, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [ctx.tenantId, plant.id, b.name, b.tag || null, a.part, a.action, a.frequency, a.owner, a.firstDue, ctx.userId]);
      id = row.id;
    }
    return { id };
  });
}

/** Adds the standard plan to a plant; tasks the plant already has are skipped. */
export async function copySourcePlan(ctx: Ctx, plant: PlantCtx, b: { startDate: string }, meta: RequestMeta) {
  const r = await write<number>(ctx, plant, meta, 'pm.source_plan_copied', 'plant', b, async (tx) => {
    await exec(tx, 'SELECT pg_advisory_xact_lock(hashtext($1))', [`${ctx.tenantId}:pm:${plant.id}`]);
    let added = 0;
    for (const t of PM_SOURCE_PLAN) {
      const row = await maybeOne<{ id: string }>(tx, `
        INSERT INTO app.pm_tasks (tenant_id, plant_id, equipment_name, part, action, frequency, owner, first_due, created_by)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9 WHERE NOT EXISTS (
          SELECT 1 FROM app.pm_tasks WHERE tenant_id = $1 AND plant_id = $2 AND equipment_name = $3 AND part = $4 AND action = $5)
        RETURNING id`,
        [ctx.tenantId, plant.id, t.equipment, t.part, t.action, t.frequency, t.owner, addDays(b.startDate, t.offsetDays), ctx.userId]);
      if (row) added += 1;
    }
    return { id: plant.id, result: added };
  });
  return { added: r.result ?? 0 };
}

export async function savePmUpdate(ctx: Ctx, plant: PlantCtx, b: m.PmUpdateInput, meta: RequestMeta) {
  const done = b.status === 'completed' ? (b.completedOn ?? todayIST()) : null;
  if (done && done > todayIST()) throw unprocessable('FUTURE_COMPLETION', 'Completion date cannot be in the future.');
  return write(ctx, plant, meta, 'pm.action_updated', 'pm_task', b, async (tx) => {
    const task = await maybeOne<{ first_due: string }>(tx,
      'SELECT first_due FROM app.pm_tasks WHERE tenant_id = $1 AND plant_id = $2 AND id = $3', [ctx.tenantId, plant.id, b.taskId]);
    if (!task || b.due < task.first_due) throw notFound('PM action');
    await exec(tx, `
      INSERT INTO app.pm_updates (tenant_id, task_id, due_date, status, completed_on, owner, notes, updated_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (tenant_id, task_id, due_date) DO UPDATE SET status = excluded.status, completed_on = excluded.completed_on,
        owner = excluded.owner, notes = excluded.notes, updated_at = now(), updated_by = excluded.updated_by`,
      [ctx.tenantId, b.taskId, b.due, b.status, done, b.owner, b.notes || null, ctx.userId]);
    return { id: b.taskId };
  });
}
