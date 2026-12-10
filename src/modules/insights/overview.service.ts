import { many } from '../../db/sql';
import { withTenant } from '../../db/tenant';
import { tenantTx } from '../../lib/context';
import { addDays, daysInclusive, diffDays, maxDate, minDate, todayIST, type ISODate } from '../../lib/dates';
import { D } from '../../lib/money';
import type { ClientCtx } from '../../types/express';
import { badge } from '../engine/core/dashboard';
import { dayValue } from '../engine/core/derive';
import { buildMis } from '../engine/core/mis';
import { getBundle, latestDate } from '../engine/engine.service';
import { evaluate, type Evaluation, type LcState } from '../lifecycle/evaluate';
import { lifecycleRulesCached, loadLifecycleInputs } from '../lifecycle/lifecycle.service';
import { listPlants } from '../plants/plants.service';
import { buildAlerts, buildSummary, type PlantAlert } from './insights';

/** Upper bound of plants evaluated per request (each one runs the engine; results are cached per data version). */
const MAX_PLANTS = 50;
const CONCURRENCY = 4;
const SPARK_DAYS = 14;

type ExpectedStatus = 'submitted' | 'corrected' | 'checked' | 'verified' | 'returned' | 'draft' | 'missing' | 'not_due';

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

/** An item in the action queue — something with an owner and a done-state. */
interface ActionItem {
  id: string;
  plantId: string;
  plantCode: string;
  kind: 'returned_logsheet' | 'draft_logsheet' | 'pending_correction' | 'lab_exceedance' | 'stock_critical' | 'register_expired' | 'breakdown_critical';
  title: string;
  detail: string;
  level: 'critical' | 'warning';
}

/** Billing / account lifecycle summary across all plants. */
interface BillingCard {
  state: LcState;
  daysToNextChange: number | null;
  nextState: LcState | null;
  overdueAmount: number;
  overdueInvoices: number;
  worstInvoiceId: string | null;
}

/**
 * GET /api/v1/overview — the company home (PRD CA-01): one entry per plant the user can access, with
 * yesterday's logsheet status, the latest MIS figures, an action queue, and billing status.
 * Tenant and plant list come from the verified ctx (listPlants), never from the request.
 */
export async function overview(ctx: ClientCtx) {
  const plants = (await listPlants(ctx)).slice(0, MAX_PLANTS);
  const today = todayIST();
  const expected = addDays(today, -1);
  const ids = plants.map((p) => p.id);

  const statusRows = ids.length === 0 ? [] : await withTenant(tenantTx(ctx), (tx) =>
    many<{ plant_id: string; last_date: string | null; exp_status: string | null; sub30: number }>(
      tx,
      `SELECT p.id AS plant_id,
              (SELECT max(l.log_date)::text FROM app.logsheets l
                WHERE l.tenant_id = p.tenant_id AND l.plant_id = p.id AND l.status <> 'draft') AS last_date,
              (SELECT l.status FROM app.logsheets l
                WHERE l.tenant_id = p.tenant_id AND l.plant_id = p.id AND l.log_date = $2::date) AS exp_status,
              (SELECT count(*)::int FROM app.logsheets l
                WHERE l.tenant_id = p.tenant_id AND l.plant_id = p.id AND l.status <> 'draft'
                  AND l.log_date BETWEEN $2::date - 29 AND $2::date) AS sub30
         FROM app.plants p
        WHERE p.tenant_id = $1 AND p.id = ANY($3::uuid[])`,
      [ctx.tenantId, expected, ids],
    ));
  const byPlant = new Map(statusRows.map((r) => [r.plant_id, r]));

  // --- Billing / lifecycle evaluation (once for the whole tenant) ---
  let billingCard: BillingCard | null = null;
  const plantEvals = new Map<string, Evaluation>();
  if (ctx.isClientAdmin && ids.length > 0) {
    try {
      const { lc, tolerance } = await lifecycleRulesCached();
      const { plants: lcPlants } = await withTenant(tenantTx(ctx), (tx) =>
        loadLifecycleInputs(tx, ctx.tenantId, today, lc, tolerance));
      let worstState: LcState = 'active';
      let worstRank = 0;
      let totalOverdue = D(0);
      let overdueCount = 0;
      let worstInvoiceId: string | null = null;
      let nearestChange: { on: ISODate; state: LcState } | null = null;
      const RANK: Record<LcState, number> = { active: 0, grace: 1, expired: 2, read_only: 3, suspended: 4, terminated: 5 };
      for (const { plant, input } of lcPlants) {
        if (plant.setup_status === 'closed') continue;
        const ev = evaluate(input, today, lc);
        plantEvals.set(plant.id, ev);
        if (RANK[ev.state] > worstRank) { worstState = ev.state; worstRank = RANK[ev.state]; }
        if (ev.nextChange && (!nearestChange || ev.nextChange.on < nearestChange.on)) {
          nearestChange = ev.nextChange;
        }
      }
      // Sum overdue invoices across all open invoices for the tenant (deduplicated by id)
      const seenInvoices = new Set<string>();
      for (const { input } of lcPlants) {
        for (const inv of input.invoices) {
          if (seenInvoices.has(inv.id)) continue;
          seenInvoices.add(inv.id);
          if (inv.dueDate < today && D(inv.balance).gt(tolerance)) {
            totalOverdue = totalOverdue.plus(inv.balance);
            overdueCount++;
            if (!worstInvoiceId) worstInvoiceId = inv.id;
          }
        }
      }
      billingCard = {
        state: worstState,
        daysToNextChange: nearestChange ? diffDays(today, nearestChange.on) : null,
        nextState: nearestChange?.state ?? null,
        overdueAmount: totalOverdue.toNumber(),
        overdueInvoices: overdueCount,
        worstInvoiceId,
      };
    } catch {
      // billing evaluation failure must not break the overview
    }
  }

  const items = await mapLimit(plants, CONCURRENCY, async (p) => {
    const st = byPlant.get(p.id);
    const live = p.setupStatus === 'live';
    const due = live && expected >= p.misStart && expected <= p.omEnd;
    const expStatus: ExpectedStatus = !due ? 'not_due' : ((st?.exp_status as ExpectedStatus | null) ?? 'missing');
    const winFrom = maxDate(p.misStart, addDays(expected, -29));
    const winTo = minDate(expected, p.omEnd);
    const windowDays = live && winFrom <= winTo ? daysInclusive(winFrom, winTo) : 0;

    let reportDate: string | null = null;
    let primary = null;
    let revenue = null;
    let compliance = null;
    let alerts: PlantAlert[] = [];
    if (live) {
      try {
        const b = await getBundle(ctx.tenantId, p.id);
        // Use yesterday (expected) for the MIS report so that the KPI figures, compliance
        // and alerts are anchored to the same date as the logsheet status check.  Fall back
        // to the latest data day only when yesterday is outside the plant's reporting window.
        const anchor = due && expected >= b.settings.plant.misStart ? expected : latestDate(b);
        reportDate = anchor;
        if (reportDate) {
          const mis = buildMis(b, reportDate);
          const first = mis.keyParameters.find((r) => r.code !== 'REVENUE');
          const rev = mis.keyParameters.find((r) => r.code === 'REVENUE');
          if (first) {
            primary = {
              code: first.code, name: first.name, unit: first.unit, decimals: first.decimals,
              today: first.today.act, mtdAvg: first.avgPerDay.mtd, mtd: first.mtd.act,
              badge: badge(first.mtdPct, first.direction),
            };
          }
          if (rev) revenue = { mtdAct: rev.mtd.act, mtdStd: rev.mtd.std, badge: badge(rev.mtdPct, rev.direction) };
          compliance = buildSummary(mis).compliance;
          alerts = buildAlerts(mis);
        }
      } catch {
        // a plant whose engine fails must not break the whole overview; it shows "no data"
      }
    }
    if (expStatus === 'missing' || expStatus === 'draft' || expStatus === 'returned') {
      alerts.unshift({
        id: 'logsheet:expected', level: 'warning', kind: 'logsheet', code: null,
        title: expStatus === 'missing' ? 'Logsheet not submitted' : `Logsheet ${expStatus}`,
        detail: `No submitted logsheet for ${expected} yet.`,
      });
    }
    const count = { critical: 0, warning: 0, info: 0 };
    for (const a of alerts) count[a.level]++;
    return {
      plantId: p.id, code: p.code, name: p.name, type: p.type, capacityMld: p.capacityMld, city: p.city,
      setupStatus: p.setupStatus, accountState: p.accountState, myRole: p.myRole, misStart: p.misStart, omEnd: p.omEnd,
      reportDate, lastLogsheetDate: st?.last_date ?? null,
      expected: { date: expected, status: expStatus },
      submissions30d: { submitted: Math.min(st?.sub30 ?? 0, windowDays), days: windowDays },
      primary, revenue, compliance,
      alerts: alerts.slice(0, 6), alertCount: count,
    };
  });

  // --- Build action queue: only actionable items with an owner and a done-state ---
  const actions: ActionItem[] = [];
  for (const p of items) {
    if (p.expected.status === 'returned') {
      actions.push({
        id: `${p.plantId}:returned`, plantId: p.plantId, plantCode: p.code,
        kind: 'returned_logsheet', level: 'warning',
        title: `${p.code}: Logsheet returned`, detail: `The ${expected} logsheet needs resubmitting.`,
      });
    }
    if (p.expected.status === 'draft') {
      actions.push({
        id: `${p.plantId}:draft`, plantId: p.plantId, plantCode: p.code,
        kind: 'draft_logsheet', level: 'warning',
        title: `${p.code}: Draft logsheet`, detail: `The ${expected} logsheet is saved but not submitted.`,
      });
    }
    // Critical alerts that require action
    for (const a of p.alerts) {
      if (a.level !== 'critical') continue;
      let kind: ActionItem['kind'] | null = null;
      if (a.kind === 'lab') kind = 'lab_exceedance';
      else if (a.kind === 'stock') kind = 'stock_critical';
      else if (a.kind === 'register') kind = 'register_expired';
      if (kind) {
        actions.push({
          id: `${p.plantId}:${a.id}`, plantId: p.plantId, plantCode: p.code,
          kind, level: 'critical',
          title: `${p.code}: ${a.title}`, detail: a.detail,
        });
      }
    }
  }

  const due = items.filter((i) => i.expected.status !== 'not_due');
  const done = due.filter((i) => ['submitted', 'corrected', 'checked', 'verified'].includes(i.expected.status));
  const liveItems = items.filter((i) => i.setupStatus === 'live');
  return {
    generatedAt: new Date().toISOString(),
    expectedDate: expected,
    plants: items,
    actions,
    billing: billingCard,
    totals: {
      plants: items.length,
      live: liveItems.length,
      settingsPending: items.filter((i) => i.setupStatus === 'settings_pending').length,
      expected: due.length,
      submitted: done.length,
      /** How many live plants are in a non-active billing state (grace, read-only, suspended, etc.). */
      accountHealth: {
        active: liveItems.filter((i) => i.accountState === 'active').length,
        grace: liveItems.filter((i) => i.accountState === 'grace').length,
        readOnly: liveItems.filter((i) => i.accountState === 'read_only').length,
        suspended: liveItems.filter((i) => i.accountState === 'suspended').length,
      },
    },
  };
}
