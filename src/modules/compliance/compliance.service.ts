import type { z } from 'zod';
import { exec, many, maybeOne, one, setClause } from '../../db/sql';
import { withTenant, type Tx } from '../../db/tenant';
import { tenantTx } from '../../lib/context';
import { notFound } from '../../lib/errors';
import type { RequestMeta } from '../../lib/request-meta';
import type { ClientCtx, PlantCtx } from '../../types/express';
import { clientActor, diff, writeAudit } from '../audit/audit.service';
import { storage, tenantKey } from '../files/storage';
import type * as c from '../../shared/schemas/compliance';

type Ctx = ClientCtx;
const T = (ctx: Ctx) => tenantTx(ctx);

const RECORD_COLS = `id, kind, document, code_base AS "codeBase", code_no AS "codeNo", copy_type AS "copyType",
  authority, bg_number AS "bgNumber", bg_value AS "bgValue", policy_number AS "policyNumber",
  sum_assured_value AS "sumAssuredValue", premium_amount AS "premiumAmount", persons_insured_no AS "personsInsuredNo",
  valid_from AS "validFrom", expiry, applicability, notes, created_at AS "createdAt", updated_at AS "updatedAt"`;

const KIND_PREFIX: Record<string, string> = {
  bank_guarantee: 'BG', insurance: 'INS', cto: 'CTO', cte: 'CTE', labour_licence: 'LL', factory_licence: 'FL',
};
const COPY_SUFFIX: Record<string, string> = { renewal: 'R', amendment: 'A', new: 'N' };

export async function listCompliance(ctx: Ctx, plant: PlantCtx) {
  return withTenant(T(ctx), (tx) => many(tx, `
    SELECT ${RECORD_COLS} FROM app.compliance_records
     WHERE tenant_id = $1 AND plant_id = $2
     ORDER BY kind, code_base NULLS LAST, created_at`,
    [ctx.tenantId, plant.id]));
}

/** Every plant's records the signed-in user may see (optionally narrowed to some plants), each with its plant name. */
export async function listComplianceAcross(ctx: Ctx, plantIds?: string[]) {
  return withTenant(T(ctx), async (tx) => {
    const params: unknown[] = [ctx.tenantId];
    let where = 'r.tenant_id = $1';
    if (!ctx.isClientAdmin && !ctx.isManagement) {
      const ids = Object.keys(ctx.plantRoles);
      if (ids.length === 0) return [];
      params.push(ids);
      where += ` AND r.plant_id = ANY(${params.length})`;
    }
    if (plantIds) {
      params.push(plantIds);
      where += ` AND r.plant_id = ANY(${params.length})`;
    }
    return many(tx, `
      SELECT r.id, r.kind, r.document, r.code_base AS "codeBase", r.code_no AS "codeNo", r.copy_type AS "copyType",
        r.authority, r.bg_number AS "bgNumber", r.bg_value AS "bgValue", r.policy_number AS "policyNumber",
        r.sum_assured_value AS "sumAssuredValue", r.premium_amount AS "premiumAmount",
        r.persons_insured_no AS "personsInsuredNo", r.valid_from AS "validFrom", r.expiry, r.applicability, r.notes,
        r.created_at AS "createdAt", r.updated_at AS "updatedAt", r.plant_id AS "plantId", p.name AS "plantName"
        FROM app.compliance_records r JOIN app.plants p ON p.id = r.plant_id AND p.tenant_id = r.tenant_id
       WHERE ${where}
       ORDER BY p.name, r.kind, r.code_base NULLS LAST, r.created_at`, params);
  });
}

async function loadRecord(tx: Tx, ctx: Ctx, plant: PlantCtx, id: string) {
  const r = await maybeOne<Record<string, unknown>>(tx,
    `SELECT ${RECORD_COLS} FROM app.compliance_records WHERE tenant_id = $1 AND plant_id = $2 AND id = $3`,
    [ctx.tenantId, plant.id, id]);
  if (!r) throw notFound('Compliance record');
  return r;
}

/** Next free code base for this kind, e.g. BG-01, BG-02 — shared by every copy (original + renewals) of one document. */
async function nextCodeBase(tx: Tx, ctx: Ctx, plant: PlantCtx, kind: string): Promise<string> {
  const prefix = KIND_PREFIX[kind] ?? 'OTH';
  const rows = await many<{ codeBase: string | null }>(tx,
    `SELECT code_base AS "codeBase" FROM app.compliance_records WHERE tenant_id = $1 AND plant_id = $2 AND kind = $3`,
    [ctx.tenantId, plant.id, kind]);
  const used = rows
    .map((r) => (r.codeBase ? Number(r.codeBase.slice(prefix.length + 1)) : NaN))
    .filter((n) => Number.isFinite(n));
  const next = (used.length ? Math.max(...used) : 0) + 1;
  return `${prefix}-${String(next).padStart(2, '0')}`;
}

/** Original → BASE-ORIGINAL; a renewal/amendment/new copy → next BASE-R1, BASE-R2, ... for that type. */
async function nextCodeNo(tx: Tx, ctx: Ctx, plant: PlantCtx, base: string, copyType: string): Promise<string> {
  if (copyType === 'original') return `${base}-ORIGINAL`;
  const suffix = COPY_SUFFIX[copyType] ?? 'R';
  const rows = await many<{ codeNo: string }>(tx,
    `SELECT code_no AS "codeNo" FROM app.compliance_records
      WHERE tenant_id = $1 AND plant_id = $2 AND code_base = $3 AND code_no LIKE $4`,
    [ctx.tenantId, plant.id, base, `${base}-${suffix}%`]);
  const used = rows
    .map((r) => Number(r.codeNo.slice(base.length + suffix.length + 2)))
    .filter((n) => Number.isFinite(n));
  const next = (used.length ? Math.max(...used) : 0) + 1;
  return `${base}-${suffix}${next}`;
}

export async function createCompliance(
  ctx: Ctx, plant: PlantCtx, b: z.infer<typeof c.complianceRecordBody>, meta: RequestMeta,
) {
  const row = await withTenant(T(ctx), async (tx) => {
    const base = await nextCodeBase(tx, ctx, plant, b.kind);
    const codeNo = await nextCodeNo(tx, ctx, plant, base, b.copyType);
    const r = await one<{ id: string }>(tx, `
      INSERT INTO app.compliance_records (
        tenant_id, plant_id, kind, document, code_base, code_no, copy_type, authority,
        bg_number, bg_value, policy_number, sum_assured_value, premium_amount, persons_insured_no,
        valid_from, expiry, applicability, notes, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
      [ctx.tenantId, plant.id, b.kind, b.document, base, codeNo, b.copyType, b.authority ?? null,
        b.bgNumber ?? null, b.bgValue ?? null, b.policyNumber ?? null, b.sumAssuredValue ?? null,
        b.premiumAmount ?? null, b.personsInsuredNo ?? null, b.validFrom ?? null, b.expiry ?? null,
        b.applicability, b.notes ?? null, ctx.userId]);
    await writeAudit(tx, clientActor(ctx), { action: 'compliance.create', entity: 'compliance_record', entityId: r.id, after: b }, meta);
    return r.id;
  });
  return withTenant(T(ctx), (tx) => loadRecord(tx, ctx, plant, row));
}

export async function patchCompliance(
  ctx: Ctx, plant: PlantCtx, id: string, b: z.infer<typeof c.compliancePatchBody>, meta: RequestMeta,
) {
  await withTenant(T(ctx), async (tx) => {
    const before = await loadRecord(tx, ctx, plant, id);
    const set = setClause({
      document: b.document, authority: b.authority, bg_number: b.bgNumber, bg_value: b.bgValue,
      policy_number: b.policyNumber, sum_assured_value: b.sumAssuredValue, premium_amount: b.premiumAmount,
      persons_insured_no: b.personsInsuredNo, valid_from: b.validFrom, expiry: b.expiry,
      applicability: b.applicability, notes: b.notes, updated_at: new Date().toISOString(), updated_by: ctx.userId,
    }, 4);
    if (set.values.length === 0) return;
    await exec(tx, `UPDATE app.compliance_records SET ${set.sql} WHERE tenant_id = $1 AND plant_id = $2 AND id = $3`,
      [ctx.tenantId, plant.id, id, ...set.values]);
    const after = await loadRecord(tx, ctx, plant, id);
    await writeAudit(tx, clientActor(ctx), { action: 'compliance.update', entity: 'compliance_record', entityId: id, ...diff(before, after) }, meta);
  });
  return withTenant(T(ctx), (tx) => loadRecord(tx, ctx, plant, id));
}

export async function deleteCompliance(ctx: Ctx, plant: PlantCtx, id: string, meta: RequestMeta) {
  await withTenant(T(ctx), async (tx) => {
    const before = await loadRecord(tx, ctx, plant, id);
    const docs = await many<{ fileKey: string }>(tx,
      `SELECT file_key AS "fileKey" FROM app.compliance_documents WHERE tenant_id = $1 AND record_id = $2`,
      [ctx.tenantId, id]);
    await exec(tx, `DELETE FROM app.compliance_records WHERE tenant_id = $1 AND plant_id = $2 AND id = $3`,
      [ctx.tenantId, plant.id, id]);
    await writeAudit(tx, clientActor(ctx), { action: 'compliance.delete', entity: 'compliance_record', entityId: id, before }, meta);
    // best-effort: remove the stored files for this record now that the row (and its FK) is gone
    if (docs.length) await storage.removeMany(docs.map((d) => d.fileKey)).catch(() => undefined);
  });
}

const DOC_COLS = `id, version, file_name AS "fileName", mime, size_bytes AS "sizeBytes", uploaded_at AS "uploadedAt"`;

export async function listDocuments(ctx: Ctx, plant: PlantCtx, recordId: string) {
  return withTenant(T(ctx), async (tx) => {
    await loadRecord(tx, ctx, plant, recordId); // 404s if the record isn't this plant's
    return many(tx, `SELECT ${DOC_COLS} FROM app.compliance_documents
       WHERE tenant_id = $1 AND record_id = $2 ORDER BY version`, [ctx.tenantId, recordId]);
  });
}

export async function addDocument(
  ctx: Ctx, plant: PlantCtx, recordId: string,
  file: { ext: string; mime: string; buffer: Buffer; originalName: string }, meta: RequestMeta,
) {
  return withTenant(T(ctx), async (tx) => {
    await loadRecord(tx, ctx, plant, recordId);
    const { version } = await one<{ version: number }>(tx,
      `SELECT COALESCE(MAX(version), 0) + 1 AS version FROM app.compliance_documents
        WHERE tenant_id = $1 AND record_id = $2`, [ctx.tenantId, recordId]);
    const key = tenantKey(ctx.tenantId, 'compliance', plant.id, recordId, `v${version}.${file.ext}`);
    await storage.put(key, file.buffer, file.mime);
    const r = await one<{ id: string }>(tx, `
      INSERT INTO app.compliance_documents (tenant_id, record_id, version, file_name, file_key, mime, size_bytes, uploaded_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [ctx.tenantId, recordId, version, file.originalName.slice(0, 200), key, file.mime, file.buffer.length, ctx.userId]);
    await writeAudit(tx, clientActor(ctx), {
      action: 'compliance.document.upload', entity: 'compliance_document', entityId: r.id, after: { recordId, version },
    }, meta);
    return one(tx, `SELECT ${DOC_COLS} FROM app.compliance_documents WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, r.id]);
  });
}

export async function documentUrl(ctx: Ctx, plant: PlantCtx, recordId: string, docId: string) {
  return withTenant(T(ctx), async (tx) => {
    await loadRecord(tx, ctx, plant, recordId);
    const r = await maybeOne<{ fileKey: string; fileName: string }>(tx,
      `SELECT file_key AS "fileKey", file_name AS "fileName" FROM app.compliance_documents
        WHERE tenant_id = $1 AND record_id = $2 AND id = $3`, [ctx.tenantId, recordId, docId]);
    if (!r) throw notFound('Document');
    return storage.signedUrl(r.fileKey, { downloadName: r.fileName });
  });
}
