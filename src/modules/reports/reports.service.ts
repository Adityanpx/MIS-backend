import { many } from '../../db/sql';
import { withTenant } from '../../db/tenant';
import { addDays, daysInclusive, monthEnd, maxDate, minDate } from '../../lib/dates';
import { badRequest, notFound, unprocessable } from '../../lib/errors';
import type { ClientCtx, PlantCtx } from '../../types/express';
import { standardAt } from '../engine/core/effective';
import { dayValue } from '../engine/core/derive';
import { eachDay } from '../engine/core/periods';
import { dailyStd, eventOn, flagFor } from '../engine/core/stats';
import type { Bundle } from '../engine/core/mis';
import { computeMetrics, downtimeHoursInPeriod, openAsOf } from '../engine/core/maintenance';
import type { ParamDef } from '../engine/core/types';
import type { StandardKind } from '../../shared/enums';
import { NUM0, NUM2, type ReportTable } from './table';

/**
 * Named in a report's subtitle so an exported file says which standard it was judged against.
 * User-facing text only ever says "execution standard", never "actual standard" — the `actual` key
 * underneath is just the stored StandardKind and is never shown.
 */
const STANDARD_SUBTITLE: Record<StandardKind, string> = {
  bidding: 'bidding standard',
  actual: 'execution standard',
};

/**
 * RPT-12 status filter. A corrected day is stored as "corrected v3", so each test matches on the
 * leading word rather than the whole cell.
 */
export const SUBMISSION_STATUS_FILTERS = ['all', 'submitted', 'draft', 'returned', 'missing'] as const;
export type SubmissionStatusFilter = (typeof SUBMISSION_STATUS_FILTERS)[number];
const head = (s: string) => s.split(' ')[0] ?? s;
const SUBMISSION_FILTERS: Record<Exclude<SubmissionStatusFilter, 'all'>, (s: string) => boolean> = {
  submitted: (s) => ['submitted', 'corrected', 'checked', 'verified'].includes(head(s)),
  draft: (s) => head(s) === 'draft',
  returned: (s) => head(s) === 'returned',
  missing: (s) => head(s) === 'missing',
};

function range(b: Bundle, from?: string, to?: string) {
  const s = b.settings.plant;
  const f = maxDate(from ?? s.misStart, s.misStart);
  const t = minDate(to ?? addDays(new Date().toISOString().slice(0, 10), -1), s.omEnd);
  if (f > t) throw badRequest('INVALID_RANGE', 'From date must be on or before the to date (within the contract).');
  return { from: f, to: t, days: daysInclusive(f, t) };
}
function param(b: Bundle, code: string): ParamDef {
  const p = b.settings.params.find((x) => x.code === code);
  if (!p) throw notFound(`Parameter ${code}`);
  return p;
}

/**
 * RPT-01…03: 1–4 SUM parameters, daily value + running total; footer over days with data only (fix D16).
 * Takes any date range so the report can follow the shared period selector; a whole calendar month is
 * just the common case, and the title still names the month when the range is exactly one.
 */
export function monthly(b: Bundle, from: string | undefined, to: string | undefined, codes: string[]): ReportTable {
  if (codes.length < 1 || codes.length > 4) throw badRequest('INVALID_PARAMS', 'Choose 1 to 4 parameters.');
  const ps = codes.map((c) => param(b, c));
  if (ps.some((p) => p.aggregation !== 'sum')) throw unprocessable('INVALID_PARAMS', 'Monthly report supports SUM-type parameters only.');
  const r = range(b, from, to);
  const wholeMonth = r.from === `${r.from.slice(0, 7)}-01` && r.to === monthEnd(r.from);
  return dailySheet(b, r, ps, wholeMonth ? `Monthly report ${r.from.slice(0, 7)}` : `Daily values ${r.from} to ${r.to}`);
}

/** One row per date between from and to for up to 4 SUM parameters (value + running total), footer over the days with data. */
function dailySheet(b: Bundle, r: { from: string; to: string; days: number }, ps: ParamDef[], title: string): ReportTable {
  const cum = new Map(ps.map((p) => [p.code, 0]));
  const stats = new Map(ps.map((p) => [p.code, [] as number[]]));
  const rows = [...eachDay(r)].map((d) => {
    const row: Record<string, string | number | null> = { date: d };
    for (const p of ps) {
      const v = dayValue(b.data, b.derived, p.code, d);
      if (v !== null) {
        cum.set(p.code, cum.get(p.code)! + v);
        stats.get(p.code)!.push(v);
      }
      row[p.code] = v;
      row[`${p.code}_cum`] = cum.get(p.code)!;
    }
    return row;
  });
  const agg = (fn: (x: number[]) => number | null) =>
    Object.fromEntries(ps.map((p) => [p.code, fn(stats.get(p.code)!)]));
  const footer = [
    { date: 'Total', ...agg((x) => x.reduce((a, v) => a + v, 0)) },
    { date: 'Average', ...agg((x) => (x.length ? x.reduce((a, v) => a + v, 0) / x.length : null)) },
    { date: 'Maximum', ...agg((x) => (x.length ? Math.max(...x) : null)) },
    { date: 'Minimum', ...agg((x) => (x.length ? Math.min(...x) : null)) },
    { date: 'Days with data', ...agg((x) => x.length) },
  ];
  return {
    title, subtitle: b.settings.plant.name,
    columns: [{ key: 'date', header: 'Date' }, ...ps.flatMap((p) => [
      { key: p.code, header: `${p.shortName ?? p.name} (${p.unit})`, numFmt: NUM2 },
      { key: `${p.code}_cum`, header: `${p.shortName ?? p.name} cumulative`, numFmt: NUM2 },
    ])],
    rows, footer,
  };
}

const DEFAULT_CUSTOM = ['INFLOW', 'EB_KWH', 'BGE_HRS', 'BGE_KWH', 'DG_HRS', 'DG_KWH', 'OUT_PH', 'OUT_BOD', 'OUT_COD', 'OUT_TSS', 'OUT_FC'];
/** RPT-04…06: totals (SUM), averages (AVG), stock movement, revenue STD vs ACT, data days. */
export function custom(
  b: Bundle, from?: string, to?: string, codes?: string[], standard?: StandardKind,
): ReportTable {
  const r = range(b, from, to);
  const ps = (codes?.length ? codes : DEFAULT_CUSTOM).map((c) => b.settings.params.find((p) => p.code === c)).filter((p): p is ParamDef => !!p);
  const rows: Array<Record<string, string | number | null>> = [];
  for (const p of ps) {
    const vals: number[] = [];
    for (const d of eachDay(r)) {
      const v = dayValue(b.data, b.derived, p.code, d);
      if (v !== null) vals.push(v);
    }
    const sum = vals.reduce((a, v) => a + v, 0);
    rows.push({ item: p.shortName ?? p.name, unit: p.unit, kind: p.aggregation === 'avg' ? 'Average' : 'Total',
      value: p.aggregation === 'avg' ? (vals.length ? sum / vals.length : null) : sum, daysWithData: vals.length });
  }
  for (const i of b.settings.stock) {
    const opening = i.openingDate >= addDays(r.from, -1) ? i.opening : b.derived.get(addDays(r.from, -1))?.stock[i.code] ?? i.opening;
    let consumed = 0;
    let received = 0;
    for (const d of eachDay(r)) {
      consumed += dayValue(b.data, b.derived, i.consumedCode, d) ?? 0;
      received += dayValue(b.data, b.derived, i.receivedCode, d) ?? 0;
    }
    rows.push({ item: `${i.name} – opening / received / consumed / closing`, unit: i.unit, kind: 'Stock',
      value: b.derived.get(r.to)?.stock[i.code] ?? null, opening, received, consumed });
  }
  // Revenue STD follows the chosen standard: the bidding commitment or the operational target.
  const kind = standard ?? b.settings.primaryStandard;
  let revStd = 0;
  let revAct = 0;
  let dataDays = 0;
  for (const d of eachDay(r)) {
    const dd = b.derived.get(d);
    revStd += (kind === 'bidding' ? dd?.revStd : dd?.revStdActual) ?? 0;
    revAct += dd?.revAct ?? 0;
    if (b.data.days.has(d)) dataDays++;
  }
  rows.push({ item: `Revenue STD (₹ million) · ${STANDARD_SUBTITLE[kind]}`, unit: '₹ M', kind: 'Total', value: revStd / 1e6 });
  rows.push({ item: 'Revenue ACT (₹ million)', unit: '₹ M', kind: 'Total', value: revAct / 1e6 });
  return {
    title: `Custom report ${r.from} to ${r.to}`, subtitle: b.settings.plant.name,
    columns: [{ key: 'item', header: 'Item', width: 40 }, { key: 'unit', header: 'UOM' }, { key: 'kind', header: 'Type' },
      { key: 'value', header: 'Value', numFmt: NUM2 }, { key: 'opening', header: 'Opening', numFmt: NUM2 },
      { key: 'received', header: 'Received', numFmt: NUM2 }, { key: 'consumed', header: 'Consumed', numFmt: NUM2 },
      { key: 'daysWithData', header: 'Days with data', numFmt: NUM0 }],
    rows, meta: { calendarDays: r.days, dataDays },
  };
}

/**
 * RPT-07: one or more parameters, each day by day against the chosen standard (v1.2). Every parameter
 * gets its own Standard / Actual / Variance columns (never a separate column per standard — picking
 * Bidding or Execution only changes what the Standard column and the variance are computed against).
 * Min/Max and the day-by-day event flag are not table columns: they roll up into the bold footer row
 * and `meta.params` instead, for the summary cards above the chart.
 */
export function trend(b: Bundle, codes: string[], from?: string, to?: string, standard?: StandardKind): ReportTable {
  if (codes.length < 1) throw badRequest('INVALID_PARAMS', 'Choose at least one parameter.');
  const ps = codes.map((c) => param(b, c));
  const r = range(b, from, to);
  const kind = standard ?? b.settings.primaryStandard;
  const values = new Map(ps.map((p) => [p.code, [] as number[]]));
  const eventCounts = new Map(ps.map((p) => [p.code, 0]));
  const latestStd = new Map<string, number | null>(ps.map((p) => [p.code, null]));
  const rows = [...eachDay(r)].map((d) => {
    const row: Record<string, string | number | null> = { date: d };
    for (const p of ps) {
      const v = dayValue(b.data, b.derived, p.code, d);
      const std = dailyStd(b.settings, p, d, kind);
      if (v !== null) values.get(p.code)!.push(v);
      if (std !== null) latestStd.set(p.code, std);
      if (v !== null && eventOn(b.settings, p, d, v, kind)) eventCounts.set(p.code, eventCounts.get(p.code)! + 1);
      const variance = v !== null && std !== null ? v - std : null;
      row[`${p.code}_std`] = std;
      row[`${p.code}_value`] = v;
      row[`${p.code}_variance`] = variance;
      // Not a table column, just a hint the client uses to colour the Variance cell (MIS-report style).
      row[`${p.code}_varFlag`] = flagFor(p.direction, variance);
    }
    return row;
  });
  const perParam = (fn: (vals: number[]) => number | null) =>
    Object.fromEntries(ps.map((p) => [`${p.code}_value`, fn(values.get(p.code)!)]));
  const footer = [
    { date: 'Standard Per Day (MLD)', ...Object.fromEntries(ps.map((p) => [`${p.code}_std`, latestStd.get(p.code) ?? null])) },
    { date: 'Average Per Day (MLD)', ...perParam((x) => (x.length ? x.reduce((a, v) => a + v, 0) / x.length : null)) },
    { date: 'Minimum Per Day (MLD)', ...perParam((x) => (x.length ? Math.min(...x) : null)) },
    { date: 'Maximum Per Day (MLD)', ...perParam((x) => (x.length ? Math.max(...x) : null)) },
    { date: 'Limit Exceed Events (Days)', ...Object.fromEntries(ps.map((p) => [`${p.code}_value`, eventCounts.get(p.code) ?? 0])) },
  ];
  const meta = {
    standard: kind,
    params: ps.map((p) => {
      const vals = values.get(p.code)!;
      return {
        code: p.code,
        name: p.name,
        unit: p.unit,
        standardPerDay: latestStd.get(p.code) ?? null,
        averagePerDay: vals.length ? vals.reduce((a, v) => a + v, 0) / vals.length : null,
        minimumPerDay: vals.length ? Math.min(...vals) : null,
        maximumPerDay: vals.length ? Math.max(...vals) : null,
        limitExceedEvents: eventCounts.get(p.code) ?? 0,
      };
    }),
  };
  return {
    title: `Trend: ${ps.map((p) => p.name).join(', ')}`,
    subtitle: `${r.from} to ${r.to} · ${STANDARD_SUBTITLE[kind]}`,
    columns: [
      { key: 'date', header: 'Date' },
      ...ps.flatMap((p) => [
        { key: `${p.code}_std`, header: `Standard ${p.name} (${p.unit})`, numFmt: NUM2 },
        { key: `${p.code}_value`, header: `Actual ${p.name} (${p.unit})`, numFmt: NUM2 },
        { key: `${p.code}_variance`, header: `Variance ${p.name} (${p.unit})`, numFmt: NUM2 },
      ]),
    ],
    rows, footer, meta,
  };
}

/** RPT-08/09: stock ledger + days of stock left. */
export function stockLedger(b: Bundle, itemCode: string, from?: string, to?: string): ReportTable {
  const i = b.settings.stock.find((x) => x.code === itemCode);
  if (!i) throw notFound('Stock item');
  const r = range(b, from, to);
  const rows = [...eachDay(r)].map((d) => {
    const prev = d === addDays(i.openingDate, 1) ? i.opening : b.derived.get(addDays(d, -1))?.stock[i.code] ?? null;
    const adj = i.adjustments.filter((a) => a.date === d).reduce((a, x) => a + x.qty, 0);
    return { date: d, opening: prev, received: dayValue(b.data, b.derived, i.receivedCode, d) ?? 0,
      consumed: dayValue(b.data, b.derived, i.consumedCode, d) ?? 0, adjustment: adj, closing: b.derived.get(d)?.stock[i.code] ?? null };
  });
  const recent: number[] = [];
  for (let d = r.to; recent.length < 30 && d >= b.settings.plant.misStart; d = addDays(d, -1)) {
    const v = b.data.days.has(d) ? dayValue(b.data, b.derived, i.consumedCode, d) : null;
    if (v !== null) recent.push(v);
  }
  const avg = recent.length ? recent.reduce((a, v) => a + v, 0) / recent.length : 0;
  const closing = b.derived.get(r.to)?.stock[i.code] ?? null;
  return { title: `Stock ledger: ${i.name}`, subtitle: `${r.from} to ${r.to}`,
    columns: ['date', 'opening', 'received', 'consumed', 'adjustment', 'closing'].map((k) => ({
      key: k, header: k[0]!.toUpperCase() + k.slice(1), numFmt: k === 'date' ? undefined : NUM2 })),
    rows, meta: { daysOfStockLeft: closing !== null && avg > 0 ? closing / avg : null, avgDailyConsumption: avg } };
}

/** RPT-10: cash book. */
export function cashBook(b: Bundle, from?: string, to?: string): ReportTable {
  const r = range(b, from, to);
  const exp = b.settings.params.find((p) => p.linkRole === 'expense');
  const rec = b.settings.params.find((p) => p.linkRole === 'cash_received');
  const desc = b.settings.params.find((p) => p.linkRole === 'description');
  let te = 0;
  let tr = 0;
  const rows = [...eachDay(r)].map((d) => {
    const e = exp ? dayValue(b.data, b.derived, exp.code, d) ?? 0 : 0;
    const rc = rec ? dayValue(b.data, b.derived, rec.code, d) ?? 0 : 0;
    te += e;
    tr += rc;
    return { date: d, opening: d === addDays(b.settings.cash.openingDate, 1) ? b.settings.cash.opening : b.derived.get(addDays(d, -1))?.cash ?? null,
      received: rc, expense: e, description: desc ? ((b.data.days.get(d)?.values[desc.code] as string | null) ?? '') : '',
      closing: b.derived.get(d)?.cash ?? null };
  });
  return { title: 'Cash book', subtitle: `${r.from} to ${r.to}`,
    columns: [{ key: 'date', header: 'Date' }, { key: 'opening', header: 'Opening', numFmt: NUM0 }, { key: 'received', header: 'Received', numFmt: NUM0 },
      { key: 'expense', header: 'Expense', numFmt: NUM0 }, { key: 'description', header: 'Description', width: 40 }, { key: 'closing', header: 'Closing', numFmt: NUM0 }],
    rows, footer: [{ date: 'Total', received: tr, expense: te }] };
}

/** RPT-11: every lab exceedance in the range, judged against the chosen standard (v1.1). */
export function labCompliance(
  b: Bundle, from?: string, to?: string, side: 'outlet' | 'inlet' | 'both' = 'outlet', standard?: StandardKind,
): ReportTable {
  const r = range(b, from, to);
  const kind = standard ?? b.settings.primaryStandard;
  const groups = side === 'both' ? ['lab_inlet', 'lab_outlet'] : [`lab_${side}`];
  const ps = b.settings.params.filter((p) => groups.includes(p.group));
  const rows: Array<Record<string, string | number | null>> = [];
  const summary: Record<string, number> = {};
  for (const d of eachDay(r)) {
    for (const p of ps) {
      const v = b.data.days.has(d) ? dayValue(b.data, b.derived, p.code, d) : null;
      if (v === null || !eventOn(b.settings, p, d, v, kind)) continue;
      const st = standardAt(p, d, kind);
      rows.push({ date: d, parameter: p.name, value: v, limit: `${st?.min ?? ''}${st?.min != null && st?.max != null ? ' – ' : ''}${st?.max != null ? `≤ ${st.max}` : ''}`,
        remarks: (b.data.days.get(d)?.values.REMARKS as string | null) ?? '' });
      summary[p.name] = (summary[p.name] ?? 0) + 1;
    }
  }
  return { title: 'Lab compliance', subtitle: `${r.from} to ${r.to} · ${STANDARD_SUBTITLE[kind]}`,
    columns: [{ key: 'date', header: 'Date' }, { key: 'parameter', header: 'Parameter' }, { key: 'value', header: 'Value', numFmt: NUM2 },
      { key: 'limit', header: 'Limit' }, { key: 'remarks', header: 'Remarks', width: 40 }],
    rows, meta: { summary } };
}

/** RPT-12: submission status per date (from the logsheets table, includes drafts and missing days). */
export async function submissions(
  ctx: ClientCtx, plant: PlantCtx, from: string, to: string, status?: SubmissionStatusFilter,
): Promise<ReportTable> {
  const f = maxDate(from, plant.misStart);
  const t = minDate(to, plant.omEnd);
  const rows = await withTenant({ tenantId: ctx.tenantId, actorId: ctx.userId }, (tx) =>
    many<{ log_date: string; status: string; version: number; submitted_name: string | null; submitted_at: string | null; source: string }>(tx,
      `SELECT l.log_date, l.status, l.version, u.name AS submitted_name, l.submitted_at, l.source FROM app.logsheets l
         LEFT JOIN app.users u ON u.tenant_id = l.tenant_id AND u.id = l.submitted_by
        WHERE l.tenant_id = $1 AND l.plant_id = $2 AND l.log_date BETWEEN $3 AND $4`, [ctx.tenantId, plant.id, f, t]));
  const by = new Map(rows.map((r) => [r.log_date, r]));
  const out = [];
  for (let d = f; d <= t; d = addDays(d, 1)) {
    const r = by.get(d);
    out.push({ date: d, status: r ? (r.status === 'corrected' ? `corrected v${r.version}` : r.status) : 'missing',
      submittedBy: r?.submitted_name ?? '', submittedAt: r?.submitted_at ?? '', source: r?.source ?? '' });
  }
  // The filter narrows the rows only. The counts stay over the whole period, so the figures above the
  // table keep describing the range rather than the current filter ("missing" days have no row at all).
  const shown = status && status !== 'all' ? out.filter((r) => SUBMISSION_FILTERS[status](r.status)) : out;
  const counts = { total: out.length } as Record<string, number>;
  for (const k of Object.keys(SUBMISSION_FILTERS) as Array<keyof typeof SUBMISSION_FILTERS>) {
    counts[k] = out.filter((r) => SUBMISSION_FILTERS[k](r.status)).length;
  }
  return { title: 'Logsheet submission status',
    subtitle: `${f} to ${t}${status && status !== 'all' ? ` · ${status} only` : ''}`,
    columns: [{ key: 'date', header: 'Date' }, { key: 'status', header: 'Status' }, { key: 'submittedBy', header: 'Submitted by' },
      { key: 'submittedAt', header: 'Submitted at', width: 24 }, { key: 'source', header: 'Source' }],
    rows: shown, meta: counts };
}

/** v1.1 RPT-13: every breakdown that started in the range, newest first. */
export function breakdownRegister(b: Bundle, from?: string, to?: string): ReportTable {
  const r = range(b, from, to);
  const bds = b.settings.maintenance.breakdowns
    .filter((bd) => bd.startedAt.slice(0, 10) >= r.from && bd.startedAt.slice(0, 10) <= r.to)
    .sort((x, y) => (x.startedAt < y.startedAt ? 1 : -1));
  const rows = bds.map((bd) => ({
    equipment: bd.equipmentName, criticality: bd.criticality, startedAt: bd.startedAt.slice(0, 16).replace('T', ' '),
    restoredAt: bd.restoredAt ? bd.restoredAt.slice(0, 16).replace('T', ' ') : '',
    downtimeHrs: bd.restoredAt ? Math.round(((new Date(bd.restoredAt).getTime() - new Date(bd.startedAt).getTime()) / 3_600_000) * 100) / 100 : null,
    status: bd.status, impact: bd.impact, fault: bd.fault,
  }));
  return { title: 'Breakdown register', subtitle: `${r.from} to ${r.to}`,
    columns: [{ key: 'equipment', header: 'Equipment', width: 24 }, { key: 'criticality', header: 'Criticality' },
      { key: 'startedAt', header: 'Started', width: 20 }, { key: 'restoredAt', header: 'Restored', width: 20 },
      { key: 'downtimeHrs', header: 'Downtime (hrs)', numFmt: NUM2 }, { key: 'status', header: 'Status' },
      { key: 'impact', header: 'Impact' }, { key: 'fault', header: 'Fault', width: 40 }],
    rows, meta: { total: rows.length, open: bds.filter((bd) => openAsOf(bd, r.to)).length } };
}

/** v1.1 RPT-14: one equipment's breakdown history + its downtime/availability over the range. */
export function equipmentHistory(b: Bundle, equipmentCode: string, from?: string, to?: string): ReportTable {
  const e = b.settings.maintenance.equipment.find((x) => x.code === equipmentCode);
  if (!e) throw notFound('Equipment');
  const r = range(b, from, to);
  const bds = b.settings.maintenance.breakdowns.filter((bd) => bd.equipmentId === e.id);
  const inRange = bds.filter((bd) => bd.startedAt.slice(0, 10) >= r.from && bd.startedAt.slice(0, 10) <= r.to)
    .sort((x, y) => (x.startedAt < y.startedAt ? 1 : -1));
  const rows = inRange.map((bd) => ({
    startedAt: bd.startedAt.slice(0, 16).replace('T', ' '), restoredAt: bd.restoredAt ? bd.restoredAt.slice(0, 16).replace('T', ' ') : '',
    status: bd.status, fault: bd.fault,
  }));
  const metrics = computeMetrics(bds, r.from, r.to, 1, e.criticality === 'critical' ? 1 : 0);
  return { title: `Equipment history: ${e.name}`, subtitle: `${r.from} to ${r.to}`,
    columns: [{ key: 'startedAt', header: 'Started', width: 20 }, { key: 'restoredAt', header: 'Restored', width: 20 },
      { key: 'status', header: 'Status' }, { key: 'fault', header: 'Fault', width: 40 }],
    rows,
    meta: { reported: metrics.reported, restored: metrics.restored, downtimeHrs: metrics.downtimeHrs, mttrHrs: metrics.mttrHrs,
      availabilityPct: metrics.availabilityPct } };
}

/** v1.1 RPT-15: downtime/availability rolled up by equipment over the range (MNT-10). */
export function downtimeSummary(b: Bundle, from?: string, to?: string): ReportTable {
  const r = range(b, from, to);
  const equipment = b.settings.maintenance.equipment.filter((e) => e.isActive);
  const rows = equipment.map((e) => {
    const bds = b.settings.maintenance.breakdowns.filter((bd) => bd.equipmentId === e.id);
    const downtimeHrs = downtimeHoursInPeriod(bds, r.from, r.to);
    const m = computeMetrics(bds, r.from, r.to, 1, 1);
    return { equipment: e.name, criticality: e.criticality, breakdowns: m.reported,
      downtimeHrs: Math.round(downtimeHrs * 100) / 100,
      availabilityPct: m.availabilityPct === null ? null : Math.round(m.availabilityPct * 10000) / 100,
      openNow: bds.filter((bd) => openAsOf(bd, r.to)).length };
  }).sort((x, y) => y.downtimeHrs - x.downtimeHrs);
  return { title: 'Downtime summary by equipment', subtitle: `${r.from} to ${r.to}`,
    columns: [{ key: 'equipment', header: 'Equipment', width: 24 }, { key: 'criticality', header: 'Criticality' },
      { key: 'breakdowns', header: 'Breakdowns', numFmt: NUM0 }, { key: 'downtimeHrs', header: 'Downtime (hrs)', numFmt: NUM2 },
      { key: 'availabilityPct', header: 'Availability %', numFmt: NUM2 }, { key: 'openNow', header: 'Open now', numFmt: NUM0 }],
    rows };
}
