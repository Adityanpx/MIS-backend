import { daysInclusive, maxDate, minDate, todayIST } from '../../lib/dates';
import { badRequest } from '../../lib/errors';
import type { ClientCtx } from '../../types/express';
import { dayValue } from '../engine/core/derive';
import { standardAt } from '../engine/core/effective';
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
  if (daysInclusive(from, to) > 800) throw badRequest('INVALID_RANGE', 'The range is too long (800 days at most).');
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

/** Total of a SUM parameter over the window (days without data add nothing). */
function totalOf(b: Bundle, code: string, w: Win) {
  const v = nums(series(b, code, w));
  return { total: sumOf(v), days: v.length };
}
const limitText = (min: number | null | undefined, max: number | null | undefined) =>
  [min != null ? `≥ ${min}` : null, max != null ? `≤ ${max}` : null].filter(Boolean).join(' · ') || null;

function qualityOf(b: Bundle, p: ParamDef, w: Win) {
  const vals = nums(series(b, p.code, w));
  const st = standardAt(p, w.to, b.settings.primaryStandard);
  let exceed = 0;
  for (const d of eachDay(w)) {
    const v = dayValue(b.data, b.derived, p.code, d);
    if (v !== null && eventOn(b.settings, p, d, v, b.settings.primaryStandard)) exceed++;
  }
  return {
    code: p.code, name: p.shortName ?? p.name.replace(/^(Inlet|Outlet) /, ''), unit: p.unit, decimals: p.decimals,
    avg: vals.length ? sumOf(vals) / vals.length : null,
    min: vals.length ? Math.min(...vals) : null, max: vals.length ? Math.max(...vals) : null,
    readings: vals.length, exceedDays: exceed, limit: limitText(st?.min, st?.max),
  };
}

/** GET /overview/analytics — one entry per live plant the user can open, for the asked dates. */
export async function analytics(ctx: ClientCtx, from: string, to: string) {
  checkRange(from, to);
  const plants = (await listPlants(ctx)).filter((p) => p.setupStatus === 'live').slice(0, MAX_PLANTS);
  const items = await mapLimit(plants, CONCURRENCY, async (p) => {
    const base = { plantId: p.id, code: p.code, name: p.name, type: p.type, capacityMld: p.capacityMld, city: p.city };
    try {
      const b = await getBundle(ctx.tenantId, p.id);
      const w = windowOf(b, from, to);
      if (!w) return { ...base, hasData: false as const };
      const inflow = hasParam(b, 'INFLOW') ? totalOf(b, 'INFLOW', w) : { total: 0, days: 0 };
      const parts = POWER_CODES.filter((c) => hasParam(b, c)).map((c) => ({ code: c, ...totalOf(b, c, w) }));
      const power = {
        total: sumOf(parts.map((x) => x.total)),
        eb: parts.find((x) => x.code === 'EB_KWH')?.total ?? 0,
        dg: parts.find((x) => x.code === 'DG_KWH')?.total ?? 0,
        bge: parts.find((x) => x.code === 'BGE_KWH')?.total ?? 0,
      };
      const chems = chemicals(b).map((i) => ({
        code: i.code, name: i.name, unit: i.unit,
        consumed: sumOf(nums(series(b, i.consumedCode, w))), received: sumOf(nums(series(b, i.receivedCode, w))),
        balance: b.derived.get(w.to)?.stock[i.code] ?? null,
      }));
      return {
        ...base, hasData: true as const, window: w,
        treated: { total: inflow.total, dataDays: inflow.days, avgPerDay: inflow.days ? inflow.total / inflow.days : null },
        capacityUsedPct: p.capacityMld > 0 && inflow.days ? (inflow.total / inflow.days / p.capacityMld) * 100 : null,
        power, powerKwhPerM3: inflow.total > 0 ? power.total / (inflow.total * 1000) : null,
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

// ------------------------------------------------------------------ plant-by-plant daily detail
export const DETAIL_KINDS = ['treated', 'power', 'biogas', 'chemical', 'inlet', 'outlet'] as const;
export type DetailKind = (typeof DETAIL_KINDS)[number];
type Cell = string | number | null;
interface Col { key: string; header: string; std?: string | null; decimals?: number }
interface DetailTable { key: string; title: string; columns: Col[]; rows: Array<Record<string, Cell>>; footer: Array<Record<string, Cell>> }

const stat = (name: string, cols: string[], vals: Record<string, number[]>, fn: (x: number[]) => Cell): Record<string, Cell> =>
  ({ date: name, ...Object.fromEntries(cols.map((c) => [c, vals[c]?.length ? fn(vals[c]!) : null])) });
const statFooter = (cols: string[], vals: Record<string, number[]>, sum = true) => [
  ...(sum ? [stat('Total', cols, vals, sumOf)] : []),
  stat('Average', cols, vals, (x) => sumOf(x) / x.length),
  stat('Maximum', cols, vals, (x) => Math.max(...x)),
  stat('Minimum', cols, vals, (x) => Math.min(...x)),
  stat('Days with data', cols, vals, (x) => x.length),
];

/** One table of dates × SUM parameters (value per day, no running total). */
function sumTable(b: Bundle, w: Win, key: string, title: string, cols: Array<{ key: string; header: string; codes: string[] }>): DetailTable | null {
  const usable = cols.map((c) => ({ ...c, codes: c.codes.filter((x) => hasParam(b, x)) })).filter((c) => c.codes.length);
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
  return { key, title, columns: [{ key: 'date', header: 'Date' }, ...usable.map((c) => ({ key: c.key, header: c.header }))], rows, footer: statFooter(usable.map((c) => c.key), vals) };
}

function chemTable(b: Bundle, w: Win, i: ReturnType<typeof chemicals>[number]): DetailTable {
  const used: number[] = [];
  let received = 0;
  const rows = [...eachDay(w)].map((d) => {
    const c = dayValue(b.data, b.derived, i.consumedCode, d);
    const r = dayValue(b.data, b.derived, i.receivedCode, d);
    if (c !== null) used.push(c);
    received += r ?? 0;
    return { date: d, consumed: c, received: r ?? 0, balance: b.derived.get(d)?.stock[i.code] ?? null } as Record<string, Cell>;
  });
  const last = rows.at(-1)?.balance ?? null;
  const cols = ['consumed'];
  const vals = { consumed: used };
  return {
    key: `chemical:${i.code}`, title: `${i.name} (${i.unit})`,
    columns: [{ key: 'date', header: 'Date' }, { key: 'consumed', header: `Consumed (${i.unit})` }, { key: 'received', header: `Received (${i.unit})` }, { key: 'balance', header: `Balance (${i.unit})` }],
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
    { date: 'Limit-exceeded days', ...Object.fromEntries(ps.map((p) => [p.code, `${exceed[p.code]} / ${vals[p.code]!.length}`])) },
  ];
  return {
    key: side, title: side === 'inlet' ? 'Inlet quality parameters' : 'Outlet quality parameters',
    columns: [{ key: 'date', header: 'Date' }, ...ps.map((p) => ({
      key: p.code, header: `${p.shortName ?? p.name.replace(/^(Inlet|Outlet) /, '')} (${p.unit})`,
      std: limitText(standardAt(p, w.to, b.settings.primaryStandard)?.min, standardAt(p, w.to, b.settings.primaryStandard)?.max), decimals: Math.max(p.decimals, 1),
    }))],
    rows, footer,
  };
}

/** GET /overview/analytics/daily — the daily tables behind a card, one block per plant. */
export async function analyticsDaily(
  ctx: ClientCtx, o: { from: string; to: string; kinds: DetailKind[]; chem?: string; plantIds?: string[] },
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
          const t = sumTable(b, w, 'treated', 'Treated volume', [{ key: 'v', header: 'Treated volume (MLD)', codes: ['INFLOW'] }]);
          if (t) tables.push(t);
        } else if (k === 'power') {
          const t = sumTable(b, w, 'power', 'Total Board Electricity Consumed', [{ key: 'eb', header: 'Board electricity (kWh)', codes: ['EB_KWH'] }]);
          if (t) tables.push(t);
        } else if (k === 'biogas') {
          const t = sumTable(b, w, 'biogas', 'Total Biogas Power Generated', [{ key: 'bge', header: 'Biogas power (kWh)', codes: ['BGE_KWH'] }]);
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

