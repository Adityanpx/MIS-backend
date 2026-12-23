import { daysInclusive, maxDate, minDate, todayIST } from '../../lib/dates';
import { badRequest } from '../../lib/errors';
import type { ClientCtx } from '../../types/express';
import { dayValue } from '../engine/core/derive';
import { standardAt, valueAt } from '../engine/core/effective';
import { eachDay } from '../engine/core/periods';
import { eventOn } from '../engine/core/stats';
import type { Bundle } from '../engine/core/mis';
import type { ParamDef } from '../engine/core/types';
import { getBundle } from '../engine/engine.service';
import { listPlants } from '../plants/plants.service';

/**
 * Portfolio overview analytics: period totals per plant (treated volume, power, chemicals, inlet / outlet quality)
 * and the plant-by-plant daily detail behind every card. Plants come from the verified ctx (listPlants), never from
 * the request; every figure comes from the engine's daily values.
 */
const MAX_PLANTS = 50;
const CONCURRENCY = 4;
const POWER_CODES = ['EB_KWH', 'DG_KWH', 'BGE_KWH'];
const QUALITY_PARAMS = 4;

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

type Win = { from: string; to: string; days: number };
/** The asked dates, kept inside the plant's MIS start / contract end and never after today. */
function windowOf(b: Bundle, from: string, to: string): Win | null {
  const s = b.settings.plant;
  const f = maxDate(from, s.misStart);
  const t = minDate(minDate(to, s.omEnd), todayIST());
  return f <= t ? { from: f, to: t, days: daysInclusive(f, t) } : null;
}
function checkRange(from: string, to: string) {
  if (from > to) throw badRequest('INVALID_RANGE', 'From date must be on or before the to date.');
  if (daysInclusive(from, to) > 800)
    throw badRequest('INVALID_RANGE', 'The range is too long (800 days at most).');
}

const sumOf = (xs: number[]) => xs.reduce((a, v) => a + v, 0);
const series = (b: Bundle, code: string, w: Win) => {
  const out: Array<number | null> = [];
  for (const d of eachDay(w)) out.push(dayValue(b.data, b.derived, code, d));
  return out;
};
const nums = (xs: Array<number | null>) => xs.filter((v): v is number => v !== null);
const hasParam = (b: Bundle, code: string) => b.settings.params.some((p) => p.code === code);
const chemicals = (b: Bundle) => b.settings.stock.filter((i) => i.active && i.code !== 'DIESEL');
const labParams = (b: Bundle, side: 'inlet' | 'outlet'): ParamDef[] =>
  b.settings.params
    .filter((p) => p.group === `lab_${side}` && p.aggregation === 'avg')
    .sort((a, c) => a.misOrder - c.misOrder || a.order - c.order)
    .slice(0, QUALITY_PARAMS);

const limitText = (min: number | null | undefined, max: number | null | undefined) =>
  [min != null ? `≥ ${min}` : null, max != null ? `≤ ${max}` : null].filter(Boolean).join(' · ') || null;

/**
 * The daily standard of a parameter on the window's last day: the contracted "standard quantity per day"
 * when the parameter is billed (BGE), otherwise the standard set on the parameter itself in Plant settings
 * (electricity, DG, chemicals, ...) - so every card that has a standard shows it.
 */
function contractStandardOf(b: Bundle, code: string, w: Win): number | null {
  const year = b.settings.contractYears.find((y) => w.to >= y.start && w.to <= y.end);
  const c = year?.components.find((x) => x.paramCode === code);
  if (c) return c.actualStdQtyPerDay ?? c.stdQtyPerDay;
  const p = b.settings.params.find((x) => x.code === code);
  return (p ? standardAt(p, w.to, b.settings.primaryStandard)?.std : null) ?? null;
}

/** Day-level stats of a SUM parameter: its period total plus the daily Standard/Average/Minimum/Maximum/Limit-reached. */
function sumStatOf(b: Bundle, code: string, w: Win) {
  const vals = nums(series(b, code, w));
  const standard = contractStandardOf(b, code, w);
  const exceedDays = standard === null ? 0 : vals.filter((v) => v > standard).length;
  return {
    total: sumOf(vals),
    dataDays: vals.length,
    avg: vals.length ? sumOf(vals) / vals.length : null,
    min: vals.length ? Math.min(...vals) : null,
    max: vals.length ? Math.max(...vals) : null,
    exceedDays,
    standard,
  };
}

function qualityOf(b: Bundle, p: ParamDef, w: Win) {
  const vals = nums(series(b, p.code, w));
  const st = standardAt(p, w.to, b.settings.primaryStandard);
  let exceed = 0;
  for (const d of eachDay(w)) {
    const v = dayValue(b.data, b.derived, p.code, d);
    if (v !== null && eventOn(b.settings, p, d, v, b.settings.primaryStandard)) exceed++;
  }
  return {
    code: p.code,
    name: p.shortName ?? p.name.replace(/^(Inlet|Outlet) /, ''),
    unit: p.unit,
    decimals: p.decimals,
    avg: vals.length ? sumOf(vals) / vals.length : null,
    min: vals.length ? Math.min(...vals) : null,
    max: vals.length ? Math.max(...vals) : null,
    readings: vals.length,
    exceedDays: exceed,
    limit: limitText(st?.min, st?.max),
  };
}

/** GET /overview/analytics — one entry per live plant the user can open, for the asked dates. */
export async function analytics(ctx: ClientCtx, from: string, to: string) {
  checkRange(from, to);
  const plants = (await listPlants(ctx)).filter((p) => p.setupStatus === 'live').slice(0, MAX_PLANTS);
  const items = await mapLimit(plants, CONCURRENCY, async (p) => {
    const base = {
      plantId: p.id,
      code: p.code,
      name: p.name,
      type: p.type,
      capacityMld: p.capacityMld,
      city: p.city,
    };
    try {
      const b = await getBundle(ctx.tenantId, p.id);
      const w = windowOf(b, from, to);
      if (!w) return { ...base, hasData: false as const };
      const inflow = hasParam(b, 'INFLOW')
        ? sumStatOf(b, 'INFLOW', w)
        : { total: 0, dataDays: 0, avg: null, min: null, max: null, exceedDays: 0, standard: null };
      const inflowStandard = inflow.standard ?? (p.capacityMld > 0 ? p.capacityMld : null);
      const parts = POWER_CODES.filter((c) => hasParam(b, c)).map((c) => ({
        code: c,
        ...sumStatOf(b, c, w),
      }));
      const eb = parts.find((x) => x.code === 'EB_KWH');
      const bge = parts.find((x) => x.code === 'BGE_KWH');
      const power = {
        total: sumOf(parts.map((x) => x.total)),
        eb: eb?.total ?? 0,
        dg: parts.find((x) => x.code === 'DG_KWH')?.total ?? 0,
        bge: bge?.total ?? 0,
      };
      const ebStat = eb
        ? { avg: eb.avg, min: eb.min, max: eb.max, exceedDays: eb.exceedDays, standard: eb.standard }
        : null;
      const bgeStat = bge
        ? { avg: bge.avg, min: bge.min, max: bge.max, exceedDays: bge.exceedDays, standard: bge.standard }
        : null;
      const dgPart = parts.find((x) => x.code === 'DG_KWH');
      const dgStat = dgPart
        ? { avg: dgPart.avg, min: dgPart.min, max: dgPart.max, exceedDays: dgPart.exceedDays, standard: dgPart.standard }
        : null;
      const chems = chemicals(b).map((i) => {
        const c = sumStatOf(b, i.consumedCode, w);
        return {
          code: i.code,
          name: i.name,
          unit: i.unit,
          consumed: c.total,
          received: sumOf(nums(series(b, i.receivedCode, w))),
          balance: b.derived.get(w.to)?.stock[i.code] ?? null,
          avg: c.avg,
          min: c.min,
          max: c.max,
          exceedDays: c.exceedDays,
          standard: c.standard,
        };
      });
      return {
        ...base,
        hasData: true as const,
        window: w,
        treated: {
          total: inflow.total,
          dataDays: inflow.dataDays,
          avgPerDay: inflow.avg,
          min: inflow.min,
          max: inflow.max,
          exceedDays: inflow.exceedDays,
          standard: inflowStandard,
        },
        capacityUsedPct:
          p.capacityMld > 0 && inflow.dataDays ? ((inflow.avg ?? 0) / p.capacityMld) * 100 : null,
        power,
        powerKwhPerM3: inflow.total > 0 ? power.total / (inflow.total * 1000) : null,
        ebStat,
        bgeStat,
        dgStat,
        chemicals: chems,
        inlet: labParams(b, 'inlet').map((x) => qualityOf(b, x, w)),
        outlet: labParams(b, 'outlet').map((x) => qualityOf(b, x, w)),
      };
    } catch {
      return { ...base, hasData: false as const };
    }
  });
  return { from, to, generatedAt: new Date().toISOString(), plants: items };
}

// ------------------------------------------------------------------ plant-user full overview (single plant, all groups)
/**
 * The plant-operator Overview: one plant's complete picture for the period, grouped exactly like the
 * on-site dashboard — Key Monitoring, Quality Control, Chemicals & Consumables, Staff, Safety, Local
 * Expenses. Every figure carries its own period Standard / Average / Minimum / Maximum / Limit-reached.
 * This is separate from `analytics()` (the Client Admin portfolio view) and never changes its shape.
 */
const KEY_CODES = ['INFLOW', 'EB_KWH', 'DG_KWH', 'BGE_KWH'];

export interface PlantStatCard {
  code: string;
  name: string;
  unit: string;
  decimals: number;
  value: number | null;
  total: number | null;
  standard: number | null;
  avg: number | null;
  min: number | null;
  max: number | null;
  exceedDays: number;
  received?: number;
  balance?: number | null;
}
export interface PlantStaffRow {
  code: string;
  name: string;
  total: number | null;
  vacant: number | null;
  present: number | null;
  leave: number | null;
  absent: number | null;
}
export interface PlantSafetyRow {
  code: string;
  name: string;
  unit: string;
  available: number | null;
  standard: number | null;
  avg: number | null;
  min: number | null;
  max: number | null;
}
export interface PlantExpenses {
  amount: number | null;
  total: number;
  description: string | null;
  standard: number | null;
  avg: number | null;
  min: number | null;
  max: number | null;
}
export interface PlantGroups {
  key: PlantStatCard[];
  inlet: PlantStatCard[];
  outlet: PlantStatCard[];
  chemicals: PlantStatCard[];
  staff: PlantStaffRow[];
  safety: PlantSafetyRow[];
  expenses: PlantExpenses | null;
}

const paramDef = (b: Bundle, code: string) => b.settings.params.find((p) => p.code === code);
const statsOf = (vals: number[]) => ({
  avg: vals.length ? sumOf(vals) / vals.length : null,
  min: vals.length ? Math.min(...vals) : null,
  max: vals.length ? Math.max(...vals) : null,
});

/** A SUM card: value = period total (not the average, which already has its own stat box), plus the breakdown. */
function statCard(
  b: Bundle,
  w: Win,
  code: string,
  name: string,
  unit: string,
  decimals: number,
  standard: number | null,
): PlantStatCard {
  const vals = nums(series(b, code, w));
  const { avg, min, max } = statsOf(vals);
  const total = sumOf(vals);
  return {
    code,
    name,
    unit,
    decimals,
    value: total,
    total,
    standard,
    avg,
    min,
    max,
    exceedDays: standard === null ? 0 : vals.filter((v) => v > standard).length,
  };
}

/** All lab parameters of a side (not capped), in MIS order — the plant-user page shows every one. */
const allLabParams = (b: Bundle, side: 'inlet' | 'outlet'): ParamDef[] =>
  b.settings.params
    .filter((p) => p.group === `lab_${side}` && p.aggregation === 'avg')
    .sort((a, c) => a.misOrder - c.misOrder || a.order - c.order);

function qualityCard(b: Bundle, p: ParamDef, w: Win): PlantStatCard {
  const vals = nums(series(b, p.code, w));
  const st = standardAt(p, w.to, b.settings.primaryStandard);
  let exceed = 0;
  for (const d of eachDay(w)) {
    const v = dayValue(b.data, b.derived, p.code, d);
    if (v !== null && eventOn(b.settings, p, d, v, b.settings.primaryStandard)) exceed++;
  }
  const { avg, min, max } = statsOf(vals);
  return {
    code: p.code,
    name: p.shortName ?? p.name.replace(/^(Inlet|Outlet) /, ''),
    unit: p.unit,
    decimals: p.decimals,
    value: avg,
    total: sumOf(vals),
    standard: st?.max ?? st?.min ?? null,
    avg,
    min,
    max,
    exceedDays: exceed,
  };
}

function plantGroups(b: Bundle, w: Win, capacityMld: number): PlantGroups {
  const key = KEY_CODES.filter((c) => hasParam(b, c)).map((c) => {
    const p = paramDef(b, c)!;
    let std = contractStandardOf(b, c, w);
    if (c === 'INFLOW' && std === null && capacityMld > 0) std = capacityMld;
    return statCard(b, w, c, p.shortName ?? p.name, p.unit, p.decimals, std);
  });

  const chemicals = b.settings.stock
    .filter((i) => i.active)
    .map((i) => {
      const card = statCard(
        b,
        w,
        i.consumedCode,
        i.name,
        i.unit,
        0,
        contractStandardOf(b, i.consumedCode, w),
      );
      return {
        ...card,
        code: i.code,
        received: sumOf(nums(series(b, i.receivedCode, w))),
        balance: b.derived.get(w.to)?.stock[i.code] ?? null,
      };
    });

  const days = [...eachDay(w)].filter((x) => b.data.days.has(x));
  const avgOver = (fn: (x: string) => number | null) => {
    const vs = days.map(fn).filter((v): v is number => v !== null);
    return vs.length ? sumOf(vs) / vs.length : null;
  };
  const staff: PlantStaffRow[] = b.settings.staff.map((c) => ({
    code: c.code,
    name: c.name,
    total: days.length ? avgOver((x) => valueAt(c.strengths, x) ?? 0) : (valueAt(c.strengths, w.to) ?? 0),
    vacant: avgOver((x) => dayValue(b.data, b.derived, c.vacantCode, x)),
    present: avgOver((x) => dayValue(b.data, b.derived, c.presentCode, x)),
    leave: avgOver((x) => dayValue(b.data, b.derived, c.leaveCode, x)),
    absent: avgOver((x) => b.derived.get(x)?.absent[c.code] ?? null),
  }));

  const safety: PlantSafetyRow[] = b.settings.safety.map((i) => {
    const vals = nums(series(b, i.availableCode, w));
    const { avg, min, max } = statsOf(vals);
    return {
      code: i.code,
      name: i.name,
      unit: 'Nos',
      available: avg,
      standard: valueAt(i.required, w.to) ?? null,
      avg,
      min,
      max,
    };
  });

  const expenseP = b.settings.params.find((p) => p.linkRole === 'expense');
  const descP = b.settings.params.find((p) => p.linkRole === 'description');
  let expenses: PlantExpenses | null = null;
  if (expenseP) {
    const vals = nums(series(b, expenseP.code, w));
    let description: string | null = null;
    if (descP) {
      for (const d of [...eachDay(w)].reverse()) {
        const v = b.data.days.get(d)?.values[descP.code];
        if (typeof v === 'string' && v) {
          description = v;
          break;
        }
      }
    }
    const { avg, min, max } = statsOf(vals);
    expenses = {
      amount: avg,
      total: sumOf(vals),
      description,
      standard: b.settings.cash.alertLimit,
      avg,
      min,
      max,
    };
  }

  return {
    key,
    inlet: allLabParams(b, 'inlet').map((p) => qualityCard(b, p, w)),
    outlet: allLabParams(b, 'outlet').map((p) => qualityCard(b, p, w)),
    chemicals,
    staff,
    safety,
    expenses,
  };
}

/** GET /overview/plant-analytics — one plant's full grouped overview for the plant-operator roles. */
export async function plantFull(ctx: ClientCtx, from: string, to: string, plantId?: string) {
  checkRange(from, to);
  const live = (await listPlants(ctx)).filter((p) => p.setupStatus === 'live').slice(0, MAX_PLANTS);
  const options = live.map((p) => ({ plantId: p.id, code: p.code, name: p.name, type: p.type }));
  const plant = (plantId ? live.find((p) => p.id === plantId) : undefined) ?? live[0];
  if (!plant) {
    return { from, to, generatedAt: new Date().toISOString(), plants: options, plant: null, groups: null };
  }
  const head = {
    plantId: plant.id,
    code: plant.code,
    name: plant.name,
    type: plant.type,
    capacityMld: plant.capacityMld,
    city: plant.city,
  };
  try {
    const b = await getBundle(ctx.tenantId, plant.id);
    const w = windowOf(b, from, to);
    return {
      from,
      to,
      generatedAt: new Date().toISOString(),
      plants: options,
      plant: head,
      window: w,
      groups: w ? plantGroups(b, w, plant.capacityMld) : null,
    };
  } catch {
    return { from, to, generatedAt: new Date().toISOString(), plants: options, plant: head, groups: null };
  }
}

// ------------------------------------------------------------------ plant-user card drill-down (one card, one plant)
export const PLANT_DAILY_KINDS = ['key', 'quality', 'chemical', 'staff', 'safety', 'expense'] as const;
export type PlantDailyKind = (typeof PLANT_DAILY_KINDS)[number];
export interface PlantDailyCol {
  key: string;
  header: string;
  decimals: number;
  /** Show the value in red when it is above / below the row's `standard` cell. */
  flag?: 'above' | 'below';
}
export interface PlantDailyFoot {
  label: string;
  value: number | null;
  unit: string;
  days?: boolean;
  exceeded?: boolean;
}
export interface PlantDaily {
  code: string;
  title: string;
  unit: string;
  kind: PlantDailyKind;
  columns: PlantDailyCol[];
  rows: Array<Record<string, Cell>>;
  footer: PlantDailyFoot[];
  dataDays: number;
}

/** The day-by-day table behind one plant-user card, plus the Total/Average/Minimum/Maximum/Limit footer. */
export async function plantDaily(
  ctx: ClientCtx,
  o: { from: string; to: string; plantId?: string; kind: PlantDailyKind; code: string },
): Promise<PlantDaily | null> {
  checkRange(o.from, o.to);
  const live = (await listPlants(ctx)).filter((p) => p.setupStatus === 'live').slice(0, MAX_PLANTS);
  const plant = (o.plantId ? live.find((p) => p.id === o.plantId) : undefined) ?? live[0];
  if (!plant) return null;
  const b = await getBundle(ctx.tenantId, plant.id);
  const w = windowOf(b, o.from, o.to);
  if (!w) return null;
  const allDays = [...eachDay(w)];

  const foot = (label: string, value: number | null, unit: string): PlantDailyFoot => ({
    label,
    value,
    unit,
  });
  const limitFoot = (vals: number[], standard: number | null): PlantDailyFoot => {
    const n = standard === null ? 0 : vals.filter((v) => v > standard).length;
    return { label: 'Limit Reached / Exceeded', value: n, unit: '', days: true, exceeded: n > 0 };
  };
  /** Date + Actual + Cumulative table for a single running-sum parameter. */
  const sumCardDaily = (
    seriesCode: string,
    unit: string,
    decimals: number,
    standard: number | null,
  ): Partial<PlantDaily> => {
    let cum = 0;
    const rows = allDays.map((d) => {
      const v = dayValue(b.data, b.derived, seriesCode, d);
      if (v !== null) cum += v;
      return { date: d, value: v, cumulative: v === null ? null : cum } as Record<string, Cell>;
    });
    const vals = nums(series(b, seriesCode, w));
    const { avg, min, max } = statsOf(vals);
    return {
      unit,
      columns: [
        { key: 'value', header: `Actual Value (${unit})`, decimals },
        { key: 'cumulative', header: `Cumulative Value (${unit})`, decimals },
      ],
      rows,
      footer: [
        foot('Total', sumOf(vals), unit),
        foot('Average', avg, unit),
        foot('Minimum', min, unit),
        foot('Maximum', max, unit),
        limitFoot(vals, standard),
      ],
      dataDays: vals.length,
    };
  };

  const base = { code: o.code, kind: o.kind };
  if (o.kind === 'key') {
    const p = paramDef(b, o.code);
    if (!p) return null;
    let std = contractStandardOf(b, o.code, w);
    if (o.code === 'INFLOW' && std === null && plant.capacityMld > 0) std = plant.capacityMld;
    return {
      ...base,
      title: p.shortName ?? p.name,
      ...sumCardDaily(o.code, p.unit, p.decimals, std),
    } as PlantDaily;
  }
  if (o.kind === 'quality') {
    const p = paramDef(b, o.code);
    if (!p) return null;
    const st = standardAt(p, w.to, b.settings.primaryStandard);
    const limit = st?.max ?? st?.min ?? null;
    const rows = allDays.map(
      (d) => ({ date: d, standard: limit, value: dayValue(b.data, b.derived, p.code, d) }) as Record<string, Cell>,
    );
    const vals = nums(series(b, p.code, w));
    const { avg, min, max } = statsOf(vals);
    let exceed = 0;
    for (const d of allDays) {
      const v = dayValue(b.data, b.derived, p.code, d);
      if (v !== null && eventOn(b.settings, p, d, v, b.settings.primaryStandard)) exceed++;
    }
    return {
      ...base,
      title: p.shortName ?? p.name.replace(/^(Inlet|Outlet) /, ''),
      unit: p.unit,
      columns: [
        { key: 'standard', header: `Standard Values${p.unit ? ` (${p.unit})` : ''}`, decimals: p.decimals },
        {
          key: 'value',
          header: `Actual value${p.unit ? ` (${p.unit})` : ''}`,
          decimals: p.decimals,
          flag: st?.max != null ? 'above' : 'below',
        },
      ],
      rows,
      footer: [
        foot('Average', avg, p.unit),
        foot('Minimum', min, p.unit),
        foot('Maximum', max, p.unit),
        { label: 'Limit Reached / Exceeded', value: exceed, unit: '', days: true, exceeded: exceed > 0 },
      ],
      dataDays: vals.length,
    };
  }
  if (o.kind === 'chemical') {
    const i = b.settings.stock.find((x) => x.code === o.code);
    if (!i) return null;
    let cum = 0;
    const rows = allDays.map((d) => {
      const c = dayValue(b.data, b.derived, i.consumedCode, d);
      if (c !== null) cum += c;
      return {
        date: d,
        value: c,
        cumulative: c === null ? null : cum,
        received: dayValue(b.data, b.derived, i.receivedCode, d),
        balance: b.derived.get(d)?.stock[i.code] ?? null,
      } as Record<string, Cell>;
    });
    const vals = nums(series(b, i.consumedCode, w));
    const { avg, min, max } = statsOf(vals);
    const std = contractStandardOf(b, i.consumedCode, w);
    return {
      ...base,
      title: i.name,
      unit: i.unit,
      columns: [
        { key: 'value', header: `Consumed (${i.unit})`, decimals: 0 },
        { key: 'cumulative', header: `Cumulative (${i.unit})`, decimals: 0 },
        { key: 'received', header: `Received (${i.unit})`, decimals: 0 },
        { key: 'balance', header: `Balance (${i.unit})`, decimals: 0 },
      ],
      rows,
      footer: [
        foot('Total Consumed', sumOf(vals), i.unit),
        foot('Average', avg, i.unit),
        foot('Minimum', min, i.unit),
        foot('Maximum', max, i.unit),
        foot('Total Received', sumOf(nums(series(b, i.receivedCode, w))), i.unit),
        limitFoot(vals, std),
      ],
      dataDays: vals.length,
    };
  }
  if (o.kind === 'staff') {
    const c = b.settings.staff.find((x) => x.code === o.code);
    if (!c) return null;
    const rows = allDays.map(
      (d) =>
        ({
          date: d,
          total: valueAt(c.strengths, d) ?? null,
          vacant: dayValue(b.data, b.derived, c.vacantCode, d),
          present: dayValue(b.data, b.derived, c.presentCode, d),
          leave: dayValue(b.data, b.derived, c.leaveCode, d),
          absent: b.derived.get(d)?.absent[c.code] ?? null,
        }) as Record<string, Cell>,
    );
    const avgCol = (fn: (d: string) => number | null) => {
      const vs = allDays.map(fn).filter((v): v is number => v !== null);
      return vs.length ? sumOf(vs) / vs.length : null;
    };
    const logged = allDays.filter((d) => b.data.days.has(d));
    return {
      ...base,
      title: c.name,
      unit: 'Nos',
      columns: [
        { key: 'total', header: 'Total', decimals: 0 },
        { key: 'vacant', header: 'Vacant', decimals: 0 },
        { key: 'present', header: 'Present', decimals: 0 },
        { key: 'leave', header: 'On-Leave', decimals: 0 },
        { key: 'absent', header: 'Absent', decimals: 0 },
      ],
      rows,
      footer: [
        foot(
          'Average Total',
          avgCol((d) => valueAt(c.strengths, d) ?? null),
          'Nos',
        ),
        foot(
          'Average Vacant',
          avgCol((d) => dayValue(b.data, b.derived, c.vacantCode, d)),
          'Nos',
        ),
        foot(
          'Average Present',
          avgCol((d) => dayValue(b.data, b.derived, c.presentCode, d)),
          'Nos',
        ),
        foot(
          'Average On-Leave',
          avgCol((d) => dayValue(b.data, b.derived, c.leaveCode, d)),
          'Nos',
        ),
        foot(
          'Average Absent',
          avgCol((d) => b.derived.get(d)?.absent[c.code] ?? null),
          'Nos',
        ),
      ],
      dataDays: logged.length,
    };
  }
  if (o.kind === 'safety') {
    const i = b.settings.safety.find((x) => x.code === o.code);
    if (!i) return null;
    const rows = allDays.map(
      (d) =>
        ({
          date: d,
          standard: valueAt(i.required, d) ?? null,
          value: dayValue(b.data, b.derived, i.availableCode, d),
        }) as Record<string, Cell>,
    );
    const vals = nums(series(b, i.availableCode, w));
    const { avg, min, max } = statsOf(vals);
    return {
      ...base,
      title: i.name,
      unit: 'Nos',
      columns: [
        { key: 'standard', header: 'Required (Nos)', decimals: 0 },
        { key: 'value', header: 'Available (Nos)', decimals: 0, flag: 'below' },
      ],
      rows,
      footer: [
        foot('Required', valueAt(i.required, w.to) ?? null, 'Nos'),
        foot('Average', avg, 'Nos'),
        foot('Minimum', min, 'Nos'),
        foot('Maximum', max, 'Nos'),
      ],
      dataDays: vals.length,
    };
  }
  // expense
  const expenseP = b.settings.params.find((p) => p.linkRole === 'expense');
  if (!expenseP) return null;
  const descP = b.settings.params.find((p) => p.linkRole === 'description');
  let cum = 0;
  const rows = allDays.map((d) => {
    const v = dayValue(b.data, b.derived, expenseP.code, d);
    if (v !== null) cum += v;
    const desc = descP ? b.data.days.get(d)?.values[descP.code] : null;
    return {
      date: d,
      value: v,
      cumulative: v === null ? null : cum,
      description: typeof desc === 'string' ? desc : null,
    } as Record<string, Cell>;
  });
  const vals = nums(series(b, expenseP.code, w));
  const { avg, min, max } = statsOf(vals);
  return {
    code: o.code,
    kind: 'expense',
    title: 'Local Site Expenses',
    unit: '₹',
    columns: [
      { key: 'value', header: 'Amount (₹)', decimals: 0 },
      { key: 'cumulative', header: 'Cumulative (₹)', decimals: 0 },
      ...(descP ? [{ key: 'description', header: 'Description', decimals: 0 }] : []),
    ],
    rows,
    footer: [
      foot('Total', sumOf(vals), '₹'),
      foot('Average', avg, '₹'),
      foot('Minimum', min, '₹'),
      foot('Maximum', max, '₹'),
    ],
    dataDays: vals.length,
  };
}

// ------------------------------------------------------------------ plant-by-plant daily detail
export const DETAIL_KINDS = [
  'treated',
  'power',
  'biogas',
  'dg',
  'chemical',
  'inlet',
  'outlet',
  'staff',
  'safety',
  'expense',
] as const;
export type DetailKind = (typeof DETAIL_KINDS)[number];
type Cell = string | number | null;
interface Col {
  key: string;
  header: string;
  std?: string | null;
  decimals?: number;
}
interface DetailTable {
  key: string;
  title: string;
  columns: Col[];
  rows: Array<Record<string, Cell>>;
  footer: Array<Record<string, Cell>>;
  /** Facts the cards need that are not table cells (a safety item's required standard, the expense alert limit). */
  meta?: Record<string, Cell>;
}

const stat = (
  name: string,
  cols: string[],
  vals: Record<string, number[]>,
  fn: (x: number[]) => Cell,
): Record<string, Cell> => ({
  date: name,
  ...Object.fromEntries(cols.map((c) => [c, vals[c]?.length ? fn(vals[c]!) : null])),
});
const statFooter = (cols: string[], vals: Record<string, number[]>, sum = true) => [
  ...(sum ? [stat('Total', cols, vals, sumOf)] : []),
  stat('Average', cols, vals, (x) => sumOf(x) / x.length),
  stat('Maximum', cols, vals, (x) => Math.max(...x)),
  stat('Minimum', cols, vals, (x) => Math.min(...x)),
  stat('Days with data', cols, vals, (x) => x.length),
];

/** One table of dates × SUM parameters (value per day, no running total). */
function sumTable(
  b: Bundle,
  w: Win,
  key: string,
  title: string,
  cols: Array<{ key: string; header: string; codes: string[] }>,
): DetailTable | null {
  const usable = cols
    .map((c) => ({ ...c, codes: c.codes.filter((x) => hasParam(b, x)) }))
    .filter((c) => c.codes.length);
  if (!usable.length) return null;
  const vals: Record<string, number[]> = Object.fromEntries(usable.map((c) => [c.key, []]));
  const rows = [...eachDay(w)].map((d) => {
    const row: Record<string, Cell> = { date: d };
    for (const c of usable) {
      const v = c.codes.map((x) => dayValue(b.data, b.derived, x, d)).filter((x): x is number => x !== null);
      row[c.key] = v.length ? sumOf(v) : null;
      if (v.length) vals[c.key]!.push(sumOf(v));
    }
    return row;
  });
  return {
    key,
    title,
    columns: [{ key: 'date', header: 'Date' }, ...usable.map((c) => ({ key: c.key, header: c.header }))],
    rows,
    footer: statFooter(
      usable.map((c) => c.key),
      vals,
    ),
  };
}

const mean = (x: number[]) => sumOf(x) / x.length;
const numbersOf = (rows: Array<Record<string, Cell>>, key: string) =>
  rows.map((r) => r[key]).filter((v): v is number => typeof v === 'number');

/** Staff Attendance: one table per staff category, a row per day (Total / Vacant / Present / On-Leave / Absent). */
function staffTables(b: Bundle, w: Win): DetailTable[] {
  return b.settings.staff.map((c) => {
    const rows = [...eachDay(w)].map((d) => {
      const logged = b.data.days.has(d);
      return {
        date: d,
        total: logged ? (valueAt(c.strengths, d) ?? null) : null,
        vacant: dayValue(b.data, b.derived, c.vacantCode, d),
        present: dayValue(b.data, b.derived, c.presentCode, d),
        leave: dayValue(b.data, b.derived, c.leaveCode, d),
        absent: b.derived.get(d)?.absent[c.code] ?? null,
      } as Record<string, Cell>;
    });
    const cols = ['total', 'vacant', 'present', 'leave', 'absent'];
    const vals = Object.fromEntries(cols.map((k) => [k, numbersOf(rows, k)]));
    return {
      key: `staff:${c.code}`,
      title: c.name,
      columns: [
        { key: 'date', header: 'Date' },
        { key: 'total', header: 'Total (Nos)' },
        { key: 'vacant', header: 'Vacant (Nos)' },
        { key: 'present', header: 'Present (Nos)' },
        { key: 'leave', header: 'On-Leave (Nos)' },
        { key: 'absent', header: 'Absent (Nos)' },
      ],
      rows,
      footer: [stat('Average', cols, vals, mean)],
      meta: { code: c.code, name: c.name },
    };
  });
}

/** Safety Items: one table per item (the days' available count) and its required standard. */
function safetyTables(b: Bundle, w: Win): DetailTable[] {
  return b.settings.safety.map((i) => {
    const rows = [...eachDay(w)].map(
      (d) => ({ date: d, v: dayValue(b.data, b.derived, i.availableCode, d) }) as Record<string, Cell>,
    );
    return {
      key: `safety:${i.code}`,
      title: i.name,
      columns: [
        { key: 'date', header: 'Date' },
        { key: 'v', header: 'Available (Nos)' },
      ],
      rows,
      footer: statFooter(['v'], { v: numbersOf(rows, 'v') }, false),
      meta: { code: i.code, name: i.name, standard: valueAt(i.required, w.to) ?? null },
    };
  });
}

/** Local Site Expenses: the day's cash expense and its description, plus the cash alert limit as the standard. */
function expenseTable(b: Bundle, w: Win): DetailTable | null {
  const expenseP = b.settings.params.find((p) => p.linkRole === 'expense');
  if (!expenseP) return null;
  const descP = b.settings.params.find((p) => p.linkRole === 'description');
  const rows = [...eachDay(w)].map((d) => {
    const desc = descP ? b.data.days.get(d)?.values[descP.code] : null;
    return {
      date: d,
      v: dayValue(b.data, b.derived, expenseP.code, d),
      description: typeof desc === 'string' ? desc : null,
    } as Record<string, Cell>;
  });
  return {
    key: 'expense',
    title: "Today's Expense Amount",
    columns: [
      { key: 'date', header: 'Date' },
      { key: 'v', header: 'Amount (₹)' },
      { key: 'description', header: 'Description' },
    ],
    rows,
    footer: statFooter(['v'], { v: numbersOf(rows, 'v') }),
    meta: { standard: b.settings.cash.alertLimit ?? null },
  };
}

function chemTable(b: Bundle, w: Win, i: ReturnType<typeof chemicals>[number]): DetailTable {
  const used: number[] = [];
  let received = 0;
  const rows = [...eachDay(w)].map((d) => {
    const c = dayValue(b.data, b.derived, i.consumedCode, d);
    const r = dayValue(b.data, b.derived, i.receivedCode, d);
    if (c !== null) used.push(c);
    received += r ?? 0;
    return {
      date: d,
      consumed: c,
      received: r ?? 0,
      balance: b.derived.get(d)?.stock[i.code] ?? null,
    } as Record<string, Cell>;
  });
  const last = rows.at(-1)?.balance ?? null;
  const cols = ['consumed'];
  const vals = { consumed: used };
  return {
    key: `chemical:${i.code}`,
    title: `${i.name} (${i.unit})`,
    columns: [
      { key: 'date', header: 'Date' },
      { key: 'consumed', header: `Consumed (${i.unit})` },
      { key: 'received', header: `Received (${i.unit})` },
      { key: 'balance', header: `Balance (${i.unit})` },
    ],
    rows,
    footer: [
      { date: 'Total consumed', consumed: sumOf(used), received: null, balance: null },
      { date: 'Total received', consumed: null, received, balance: null },
      { date: 'Closing balance', consumed: null, received: null, balance: last },
      ...statFooter(cols, vals, false),
    ],
  };
}

function qualityTable(b: Bundle, w: Win, side: 'inlet' | 'outlet'): DetailTable | null {
  const ps = labParams(b, side);
  if (!ps.length) return null;
  const vals: Record<string, number[]> = Object.fromEntries(ps.map((p) => [p.code, []]));
  const exceed: Record<string, number> = Object.fromEntries(ps.map((p) => [p.code, 0]));
  const rows = [...eachDay(w)].map((d) => {
    const row: Record<string, Cell> = { date: d };
    for (const p of ps) {
      const v = dayValue(b.data, b.derived, p.code, d);
      row[p.code] = v;
      if (v !== null) {
        vals[p.code]!.push(v);
        if (eventOn(b.settings, p, d, v, b.settings.primaryStandard)) exceed[p.code]!++;
      }
    }
    return row;
  });
  const codes = ps.map((p) => p.code);
  const footer = [
    stat('Average', codes, vals, (x) => sumOf(x) / x.length),
    stat('Minimum', codes, vals, (x) => Math.min(...x)),
    stat('Maximum', codes, vals, (x) => Math.max(...x)),
    {
      date: 'Limit-exceeded days',
      ...Object.fromEntries(ps.map((p) => [p.code, `${exceed[p.code]} / ${vals[p.code]!.length}`])),
    },
  ];
  return {
    key: side,
    title: side === 'inlet' ? 'Inlet quality parameters' : 'Outlet quality parameters',
    columns: [
      { key: 'date', header: 'Date' },
      ...ps.map((p) => ({
        key: p.code,
        header: `${p.shortName ?? p.name.replace(/^(Inlet|Outlet) /, '')} (${p.unit})`,
        std: limitText(
          standardAt(p, w.to, b.settings.primaryStandard)?.min,
          standardAt(p, w.to, b.settings.primaryStandard)?.max,
        ),
        decimals: Math.max(p.decimals, 1),
      })),
    ],
    rows,
    footer,
  };
}

/** GET /overview/analytics/daily — the daily tables behind a card, one block per plant. */
export async function analyticsDaily(
  ctx: ClientCtx,
  o: { from: string; to: string; kinds: DetailKind[]; chem?: string; plantIds?: string[] },
) {
  checkRange(o.from, o.to);
  const all = (await listPlants(ctx)).filter((p) => p.setupStatus === 'live').slice(0, MAX_PLANTS);
  const plants = o.plantIds?.length ? all.filter((p) => o.plantIds!.includes(p.id)) : all;
  const blocks = await mapLimit(plants, CONCURRENCY, async (p) => {
    const head = { plantId: p.id, code: p.code, name: p.name, type: p.type };
    try {
      const b = await getBundle(ctx.tenantId, p.id);
      const w = windowOf(b, o.from, o.to);
      if (!w) return { ...head, tables: [] as DetailTable[] };
      const tables: DetailTable[] = [];
      for (const k of o.kinds) {
        if (k === 'treated') {
          const t = sumTable(b, w, 'treated', 'Sewage Inflow Volume', [
            { key: 'v', header: 'Sewage inflow volume (MLD)', codes: ['INFLOW'] },
          ]);
          if (t) tables.push(t);
        } else if (k === 'power') {
          const t = sumTable(b, w, 'power', 'Total Board Electricity Consumed', [
            { key: 'eb', header: 'Board electricity (kWh)', codes: ['EB_KWH'] },
          ]);
          if (t) tables.push(t);
        } else if (k === 'biogas') {
          const t = sumTable(b, w, 'biogas', 'Total Biogas Power Generated', [
            { key: 'bge', header: 'Biogas power (kWh)', codes: ['BGE_KWH'] },
          ]);
          if (t) tables.push(t);
        } else if (k === 'dg') {
          const t = sumTable(b, w, 'dg', 'Diesel Generator Power Generation', [
            { key: 'dg', header: 'Diesel generator power (kWh)', codes: ['DG_KWH'] },
          ]);
          if (t) tables.push(t);
        } else if (k === 'staff') {
          tables.push(...staffTables(b, w));
        } else if (k === 'safety') {
          tables.push(...safetyTables(b, w));
        } else if (k === 'expense') {
          const t = expenseTable(b, w);
          if (t) tables.push(t);
        } else if (k === 'chemical') {
          for (const i of chemicals(b)) if (!o.chem || i.code === o.chem) tables.push(chemTable(b, w, i));
        } else {
          const t = qualityTable(b, w, k);
          if (t) tables.push(t);
        }
      }
      return { ...head, window: w, tables };
    } catch {
      return { ...head, tables: [] as DetailTable[] };
    }
  });
  return { from: o.from, to: o.to, plants: blocks };
}
