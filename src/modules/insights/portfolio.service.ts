import { addDays, addMonths, diffDays, maxDate, minDate, monthStart, todayIST, type ISODate } from '../../lib/dates';
import { logger } from '../../lib/logger';
import type { ClientCtx } from '../../types/express';
import type { StandardKind } from '../../shared/enums';
import { getBundle } from '../engine/engine.service';
import { buildMis } from '../engine/core/mis';
import { listPlants } from '../plants/plants.service';
/** Period presets for the portfolio view. */
export const PORTFOLIO_PERIODS = ['this_month', 'last_month', 'quarter', 'contract_to_date'] as const;
export type PortfolioPeriod = (typeof PORTFOLIO_PERIODS)[number];
import {
  buildPortfolioRow, REPORTING_ACCOUNT_STATES, sortIssues, summarize,
  type PlantInput, type PortfolioIssue, type PortfolioRow, type PortfolioSummary,
} from './portfolio.rows';

export type { PortfolioIssue, PortfolioRow, PortfolioSummary } from './portfolio.rows';

const CONCURRENCY = 10;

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

export interface PortfolioReport {
  reportDate: string;
  today: string;
  standard: StandardKind | 'primary';
  period: PortfolioPeriod | null;
  periodFrom: string | null;
  summary: PortfolioSummary;
  rows: PortfolioRow[];
  issues: PortfolioIssue[];
}

/** Resolve a named period into {from, to} dates. `to` is always yesterday or earlier. */
function resolvePeriod(period: PortfolioPeriod | null, dateFallback: ISODate, today: ISODate): { from: ISODate; to: ISODate } {
  const yesterday = addDays(today, -1);
  if (!period) return { from: dateFallback, to: dateFallback };

  switch (period) {
    case 'this_month': {
      const ms = monthStart(yesterday);
      return { from: ms, to: yesterday };
    }
    case 'last_month': {
      const prevMs = addMonths(monthStart(yesterday), -1);
      const prevEnd = addDays(monthStart(yesterday), -1);
      return { from: prevMs, to: prevEnd };
    }
    case 'quarter': {
      // Current quarter: Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec
      const m = Number(yesterday.slice(5, 7));
      const qStart = Math.floor((m - 1) / 3) * 3 + 1;
      const qs = `${yesterday.slice(0, 4)}-${String(qStart).padStart(2, '0')}-01`;
      return { from: qs, to: yesterday };
    }
    case 'contract_to_date': {
      // Will be clamped per-plant to its misStart in buildPortfolioRow
      return { from: '2000-01-01', to: yesterday };
    }
  }
}

export interface PortfolioOpts {
  date: ISODate;
  period: PortfolioPeriod | null;
  standard: StandardKind | 'primary';
}

/**
 * GET /api/v1/company/portfolio (MGT-11, §16A/C3): one row per plant of the company plus every system-detected issue.
 * Each row is built from the same MIS report the plant pages show (getBundle + buildMis), never a separate data path.
 */
export async function portfolio(ctx: ClientCtx, opts: PortfolioOpts): Promise<PortfolioReport> {
  const today = todayIST();
  const { from, to } = resolvePeriod(opts.period, opts.date, today);
  const plants = await listPlants(ctx);
  const built = await mapLimit(plants, CONCURRENCY, async (p) => {
    const reporting = p.setupStatus === 'live' && (REPORTING_ACCOUNT_STATES as readonly string[]).includes(p.accountState);
    let input: PlantInput;
    if (!reporting) input = { kind: 'not_live' };
    else if (to > today || to < p.misStart) input = { kind: 'not_due' };
    else {
      try {
        const b = await getBundle(ctx.tenantId, p.id);
        if (to < b.settings.plant.misStart) {
          input = { kind: 'not_due' };
        } else {
          const rangeFrom = maxDate(from, b.settings.plant.misStart);
          input = {
            kind: 'mis',
            mis: buildMis(b, to, {}, rangeFrom < to ? rangeFrom : null),
            longOpenAlertDays: b.settings.maintenance.longOpenAlertDays,
            bundle: b,
          };
        }
      } catch (err) {
        logger.warn({ err, plantId: p.id, date: to }, 'portfolio: MIS could not be built');
        input = { kind: 'unavailable' };
      }
    }
    return buildPortfolioRow(p, input, { standard: opts.standard, date: to, today, from, omStart: p.omStart, omEnd: p.omEnd });
  });
  const rows = built.map((b) => b.row);
  const issues = sortIssues(built.flatMap((b) => b.issues));
  return {
    reportDate: to, today, standard: opts.standard,
    period: opts.period, periodFrom: opts.period ? from : null,
    summary: summarize(rows, issues), rows, issues,
  };
}

/**
 * Portfolio defaults to **yesterday** (the latest date with complete data).
 * Today's logsheet hasn't been submitted yet in almost every plant, so defaulting
 * to today fills the screen with false "missing logsheet" warnings.
 */
export const portfolioDefaultDate = (): string => addDays(todayIST(), -1);
