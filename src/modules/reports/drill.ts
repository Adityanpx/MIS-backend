import { addDays, maxDate, minDate, todayIST } from '../../lib/dates';
import { badRequest, notFound } from '../../lib/errors';
import type { StandardKind } from '../../shared/enums';
import { dayValue } from '../engine/core/derive';
import { isActive, valueAt } from '../engine/core/effective';
import type { Bundle } from '../engine/core/mis';
import { eachDay } from '../engine/core/periods';
import { eventOn } from '../engine/core/stats';
import { NUM0, NUM2, type ReportTable } from './table';

/**
 * The day-by-day values behind one figure of the MIS report: only the columns that figure needs.
 *   value   a parameter (or REVENUE): value, running total (totals only), limit exceeded
 *   balance a chemical's stock: received, consumed, balance
 *   cash    item = spent | received | inhand
 *   staff   item = category name, field = which count
 *   safety  item = safety item name: required, available, deficit
 */
export const DRILL_VIEWS = ['value', 'balance', 'cash', 'staff', 'safety'] as const;
export const STAFF_FIELDS = ['contract', 'vacant', 'present', 'leave', 'absent'] as const;
export interface DrillQuery {
  view: (typeof DRILL_VIEWS)[number];
  item: string;
  field?: (typeof STAFF_FIELDS)[number];
  from?: string;
  to?: string;
  standard?: StandardKind;
}

type Cell = string | number | null;
type Row = Record<string, Cell>;
type Col = ReportTable['columns'][number];
type Stat = 'Total' | 'Average' | 'Maximum' | 'Minimum' | 'Days with data';

const sum = (x: number[]) => x.reduce((a, v) => a + v, 0);
const STAT: Record<Stat, (x: number[]) => number | null> = {
  Total: sum,
  Average: (x) => (x.length ? sum(x) / x.length : null),
  Maximum: (x) => (x.length ? Math.max(...x) : null),
  Minimum: (x) => (x.length ? Math.min(...x) : null),
  'Days with data': (x) => x.length,
};

/** Footer rows over the numeric `keys`; `exceeded` adds the number of flagged days to the Total row. */
function footer(rows: Row[], keys: string[], stats: Stat[], exceeded = false): Row[] {
  return stats.map((name) => ({
    date: name,
    ...Object.fromEntries(keys.map((k) => [k, STAT[name](rows.map((r) => r[k]).filter((v): v is number => typeof v === 'number'))])),
    ...(exceeded && name === 'Total' ? { exceeded: rows.filter((r) => r.exceeded === 'YES').length } : {}),
  }));
}

const ALL_STATS: Stat[] = ['Total', 'Average', 'Maximum', 'Minimum', 'Days with data'];
const LEVEL_STATS: Stat[] = ['Average', 'Maximum', 'Minimum', 'Days with data'];

export function drill(b: Bundle, q: DrillQuery): ReportTable {
  const s = b.settings;
  const from = maxDate(q.from ?? s.plant.misStart, s.plant.misStart);
  const to = minDate(q.to ?? addDays(todayIST(), -1), s.plant.omEnd);
  if (from > to) throw badRequest('INVALID_RANGE', 'From date must be on or before the to date (within the contract).');
  const days = [...eachDay({ from, to, days: 0 })];
  const logged = (d: string) => b.data.days.has(d);
  const table = (name: string, columns: Col[], rows: Row[], foot: Row[], merge: 'sum' | 'avg' = 'sum'): ReportTable => ({
    title: `${name} ${from} to ${to}`,
    subtitle: s.plant.name,
    columns: [{ key: 'date', header: 'Date' }, ...columns],
    rows,
    footer: foot,
    meta: { name, merge },
  });
  const flag: Col = { key: 'exceeded', header: 'Limit exceeded' };

  if (q.view === 'value' && q.item === 'REVENUE') {
    const kind = q.standard ?? s.primaryStandard;
    let cum = 0;
    const rows = days.map((d) => {
      const dd = b.derived.get(d);
      const v = dd?.hasData ? dd.revAct / 1e6 : null;
      cum += v ?? 0;
      const short = dd?.hasData && dd.revAct < (kind === 'bidding' ? dd.revStd : dd.revStdActual);
      return { date: d, value: v, cum, exceeded: short ? 'YES' : '' };
    });
    return table('O&M revenue', [
      { key: 'value', header: 'O&M revenue (₹ million)', numFmt: NUM2 },
      { key: 'cum', header: 'O&M revenue cumulative', numFmt: NUM2 },
      flag,
    ], rows, footer(rows, ['value'], ALL_STATS, true));
  }

  if (q.view === 'value') {
    const p = s.params.find((x) => x.code === q.item);
    if (!p || p.aggregation === 'text') throw notFound('Parameter');
    const kind = q.standard ?? s.primaryStandard;
    const total = p.aggregation === 'sum';
    const stock = s.stock.find((i) => i.consumedCode === p.code);
    const name = stock ? `${stock.name} consumed` : (p.shortName ?? p.name);
    const numFmt = p.decimals === 0 ? NUM0 : NUM2;
    let cum = 0;
    const rows = days.map((d) => {
      const v = isActive(p, d) ? dayValue(b.data, b.derived, p.code, d) : null;
      cum += v ?? 0;
      const over = v !== null && logged(d) && eventOn(s, p, d, v, kind);
      return { date: d, value: v, ...(total ? { cum } : {}), exceeded: over ? 'YES' : '' };
    });
    return table(name, [
      { key: 'value', header: `${name} (${stock?.unit ?? p.unit})`, numFmt },
      ...(total ? [{ key: 'cum', header: `${name} cumulative`, numFmt }] : []),
      flag,
    ], rows, footer(rows, ['value'], total ? ALL_STATS : LEVEL_STATS, true), total ? 'sum' : 'avg');
  }

  if (q.view === 'balance') {
    const i = s.stock.find((x) => x.consumedCode === q.item);
    if (!i) throw notFound('Stock item');
    const rows = days.map((d) => ({
      date: d,
      received: logged(d) ? (dayValue(b.data, b.derived, i.receivedCode, d) ?? 0) : null,
      consumed: logged(d) ? (dayValue(b.data, b.derived, i.consumedCode, d) ?? 0) : null,
      balance: b.derived.get(d)?.stock[i.code] ?? null,
    }));
    return table(`${i.name} stock`, [
      { key: 'received', header: `Received (${i.unit})`, numFmt: NUM2 },
      { key: 'consumed', header: `Consumed (${i.unit})`, numFmt: NUM2 },
      { key: 'balance', header: `Balance (${i.unit})`, numFmt: NUM2 },
    ], rows, footer(rows, ['received', 'consumed'], ['Total']));
  }

  if (q.view === 'cash') {
    const code = (role: string) => s.params.find((p) => p.linkRole === role)?.code;
    const spentCode = code('expense');
    const receivedCode = code('cash_received');
    const descCode = code('description');
    const money = (c: string | undefined, d: string) => (logged(d) ? ((c ? dayValue(b.data, b.derived, c, d) : null) ?? 0) : null);
    if (q.item === 'inhand') {
      const rows = days.map((d) => ({ date: d, received: money(receivedCode, d), spent: money(spentCode, d), inhand: b.derived.get(d)?.cash ?? null }));
      return table('Cash in hand', [
        { key: 'received', header: 'Received (₹)', numFmt: NUM0 },
        { key: 'spent', header: 'Spent (₹)', numFmt: NUM0 },
        { key: 'inhand', header: 'Cash in hand (₹)', numFmt: NUM0 },
      ], rows, footer(rows, ['received', 'spent'], ['Total']));
    }
    if (q.item !== 'spent' && q.item !== 'received') throw notFound('Cash figure');
    const spent = q.item === 'spent';
    const label = spent ? 'Spent' : 'Received';
    let cum = 0;
    const rows = days.map((d) => {
      const v = money(spent ? spentCode : receivedCode, d);
      cum += v ?? 0;
      const text = spent && descCode ? ((b.data.days.get(d)?.values[descCode] as string | null) ?? '') : '';
      return { date: d, value: v, cum, ...(spent ? { description: text } : {}) };
    });
    return table(`Cash ${label.toLowerCase()}`, [
      { key: 'value', header: `${label} (₹)`, numFmt: NUM0 },
      { key: 'cum', header: `${label} cumulative`, numFmt: NUM0 },
      ...(spent ? [{ key: 'description', header: 'Description', width: 40 }] : []),
    ], rows, footer(rows, ['value'], ['Total']));
  }

  if (q.view === 'staff') {
    const c = s.staff.find((x) => x.name === q.item);
    if (!c || !q.field) throw notFound('Staff category');
    const field = q.field;
    const label = { contract: 'On contract', vacant: 'Vacant', present: 'Present', leave: 'Leave', absent: 'Absent' }[field];
    const read = (d: string): number | null => {
      if (!logged(d)) return null;
      if (field === 'contract') return valueAt(c.strengths, d) ?? 0;
      if (field === 'absent') return b.derived.get(d)?.absent[c.code] ?? null;
      const code = field === 'vacant' ? c.vacantCode : field === 'present' ? c.presentCode : c.leaveCode;
      return dayValue(b.data, b.derived, code, d) ?? 0;
    };
    const rows = days.map((d) => ({ date: d, value: read(d) }));
    return table(`${c.name} ${label.toLowerCase()}`, [{ key: 'value', header: `${c.name}: ${label}`, numFmt: NUM0 }], rows,
      footer(rows, ['value'], LEVEL_STATS));
  }

  const item = s.safety.find((x) => x.name === q.item);
  if (!item) throw notFound('Safety item');
  const rows = days.map((d) => {
    const required = valueAt(item.required, d) ?? 0;
    const actual = logged(d) ? dayValue(b.data, b.derived, item.availableCode, d) : null;
    return { date: d, required: logged(d) ? required : null, actual, deficit: actual === null ? null : required - actual };
  });
  return table(item.name, [
    { key: 'required', header: 'Required', numFmt: NUM0 },
    { key: 'actual', header: 'Available', numFmt: NUM0 },
    { key: 'deficit', header: 'Deficit', numFmt: NUM0 },
  ], rows, footer(rows, ['required', 'actual', 'deficit'], LEVEL_STATS));
}
