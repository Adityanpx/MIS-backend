import { Router, type Request } from 'express';
import { z } from 'zod';
import { maybeOne, one } from '../../db/sql';
import { withTenant } from '../../db/tenant';
import { clientCtx, tenantTx } from '../../lib/context';
import { badRequest, forbidden, notFound } from '../../lib/errors';
import { asyncHandler, noContent, ok } from '../../lib/http';
import { parseBody, parseQuery } from '../../lib/validate';
import { accountState } from '../../middleware/account-state';
import { plantAccess } from '../../middleware/plant-access';
import { STANDARD_KINDS } from '../../shared/enums';
import { env } from '../../config/env';
import { renderPdf } from '../pdf/browser';
import { dailyReportHtml } from '../pdf/templates/daily-report';
import { isoDate } from '../../shared/schemas/common';
import {
  DEFAULT_DASHBOARD_WIDGETS,
  dashboardLayoutBody,
  type DashboardLayout,
} from '../../shared/schemas/dashboard';
import { tablesToXlsx } from '../reports/table';
import {
  analytics,
  analyticsDaily,
  DETAIL_KINDS,
  plantDaily,
  plantFull,
  PLANT_DAILY_KINDS,
} from './overview.analytics';
import { listComplianceAcross } from '../compliance/compliance.service';
import { overview } from './overview.service';
import { portfolioTables } from './portfolio.export';
import { portfolio, portfolioDefaultDate, PORTFOLIO_PERIODS } from './portfolio.service';

/** Mounted at /api/v1/overview (after authClient + requireTermsAccepted). */
export const overviewRouter = Router();
overviewRouter.get(
  '/',
  asyncHandler(async (req, res) => ok(res, await overview(clientCtx(req)))),
);

const analyticsQuery = z.object({ from: isoDate, to: isoDate }).strict();
overviewRouter.get(
  '/analytics',
  asyncHandler(async (req, res) => {
    const q = parseQuery(req, analyticsQuery);
    ok(res, await analytics(clientCtx(req), q.from, q.to));
  }),
);
const plantAnalyticsQuery = z
  .object({ from: isoDate, to: isoDate, plant: z.string().uuid().optional() })
  .strict();
overviewRouter.get(
  '/plant-analytics',
  asyncHandler(async (req, res) => {
    const q = parseQuery(req, plantAnalyticsQuery);
    ok(res, await plantFull(clientCtx(req), q.from, q.to, q.plant));
  }),
);
const plantDailyQuery = z
  .object({
    from: isoDate,
    to: isoDate,
    plant: z.string().uuid().optional(),
    kind: z.enum(PLANT_DAILY_KINDS),
    code: z
      .string()
      .regex(/^[A-Za-z0-9_]+$/)
      .max(64),
  })
  .strict();
overviewRouter.get(
  '/plant-analytics/daily',
  asyncHandler(async (req, res) => {
    const q = parseQuery(req, plantDailyQuery);
    ok(
      res,
      await plantDaily(clientCtx(req), {
        from: q.from,
        to: q.to,
        plantId: q.plant,
        kind: q.kind,
        code: q.code,
      }),
    );
  }),
);

const csv = <T extends z.ZodTypeAny>(item: T) =>
  z
    .string()
    .transform((s) => s.split(',').filter(Boolean))
    .pipe(z.array(item).max(60));
const dailyQuery = z
  .object({
    from: isoDate,
    to: isoDate,
    kinds: csv(z.enum(DETAIL_KINDS)).refine((a) => a.length > 0),
    chem: z
      .string()
      .regex(/^[A-Z0-9_]+$/)
      .optional(),
    plants: csv(z.string().uuid()).optional(),
    format: z.enum(['json', 'pdf']).default('json'),
    /** Heading of the PDF: the title shown on screen. */
    title: z.string().max(120).optional(),
  })
  .strict();
overviewRouter.get(
  '/compliance',
  asyncHandler(async (req, res) => {
    const q = parseQuery(req, z.object({ plants: csv(z.string().uuid()).optional() }).strict());
    ok(res, await listComplianceAcross(clientCtx(req), q.plants));
  }),
);
overviewRouter.get(
  '/analytics/daily',
  asyncHandler(async (req, res) => {
    const q = parseQuery(req, dailyQuery);
    const report = await analyticsDaily(clientCtx(req), {
      from: q.from,
      to: q.to,
      kinds: q.kinds,
      chem: q.chem,
      plantIds: q.plants,
    });
    if (q.format === 'pdf') {
      if (!env.PDF_ENABLED) throw badRequest('PDF_DISABLED', 'PDF generation is turned off.');
      const title = q.title ?? 'Daily report';
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${title.replace(/[^A-Za-z0-9 _-]+/g, '').trim()} ${q.from} to ${q.to}.pdf"`,
      );
      res.send(await renderPdf(dailyReportHtml(report, title), { format: 'A4', landscape: true }));
      return;
    }
    ok(res, report);
  }),
);

/** Mounted at /api/v1/company/portfolio (v1.1, MGT-11): Client Admin or Management, read-only. */
export const portfolioRouter = Router();
const portfolioQuery = z
  .object({
    date: isoDate.optional(),
    period: z.enum(PORTFOLIO_PERIODS).optional(),
    standard: z.enum([...STANDARD_KINDS, 'primary']).default('primary'),
    format: z.enum(['json', 'xlsx']).default('json'),
  })
  .strict();
portfolioRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const q = parseQuery(req, portfolioQuery);
    const report = await portfolio(clientCtx(req), {
      date: q.date ?? portfolioDefaultDate(),
      period: q.period ?? null,
      standard: q.standard,
    });
    if (q.format === 'xlsx') {
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="Portfolio-${report.reportDate}.xlsx"`);
      res.send(await tablesToXlsx(portfolioTables(report)));
      return;
    }
    ok(res, report);
  }),
);

/**
 * Mounted at /api/v1/plants/:plantId/dashboard/layout — the signed-in user's own widget layout for this plant.
 * A personal UI preference: no audit entry, readable in every account state, never writable during act-as.
 */
export const layoutRouter = Router({ mergeParams: true });
const gate = [plantAccess('any'), accountState('read')];
const plantOf = (req: Request) => {
  if (!req.plant) throw notFound('Plant');
  return req.plant;
};

layoutRouter.get(
  '/',
  ...gate,
  asyncHandler(async (req, res) => {
    const ctx = clientCtx(req);
    const plant = plantOf(req);
    const row = await withTenant(tenantTx(ctx), (tx) =>
      maybeOne<{ layout: DashboardLayout; updated_at: string }>(
        tx,
        'SELECT layout, updated_at FROM app.dashboard_layouts WHERE tenant_id = $1 AND user_id = $2 AND plant_id = $3',
        [ctx.tenantId, ctx.userId, plant.id],
      ),
    );
    ok(res, {
      layout: row?.layout ?? null,
      updatedAt: row?.updated_at ?? null,
      defaults: DEFAULT_DASHBOARD_WIDGETS,
    });
  }),
);

layoutRouter.put(
  '/',
  ...gate,
  asyncHandler(async (req, res) => {
    const ctx = clientCtx(req);
    if (ctx.actingAsAdminId) throw forbidden('ACT_AS_NOT_ALLOWED', 'Not allowed during a support session.');
    const plant = plantOf(req);
    const { layout } = parseBody(req, dashboardLayoutBody);
    const row = await withTenant(tenantTx(ctx), (tx) =>
      one<{ layout: DashboardLayout; updated_at: string }>(
        tx,
        `INSERT INTO app.dashboard_layouts (tenant_id, user_id, plant_id, layout) VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (tenant_id, user_id, plant_id) DO UPDATE SET layout = EXCLUDED.layout, updated_at = now()
     RETURNING layout, updated_at`,
        [ctx.tenantId, ctx.userId, plant.id, JSON.stringify(layout)],
      ),
    );
    ok(res, { layout: row.layout, updatedAt: row.updated_at, defaults: DEFAULT_DASHBOARD_WIDGETS });
  }),
);

layoutRouter.delete(
  '/',
  ...gate,
  asyncHandler(async (req, res) => {
    const ctx = clientCtx(req);
    if (ctx.actingAsAdminId) throw forbidden('ACT_AS_NOT_ALLOWED', 'Not allowed during a support session.');
    const plant = plantOf(req);
    await withTenant(tenantTx(ctx), (tx) =>
      maybeOne(
        tx,
        'DELETE FROM app.dashboard_layouts WHERE tenant_id = $1 AND user_id = $2 AND plant_id = $3 RETURNING plant_id',
        [ctx.tenantId, ctx.userId, plant.id],
      ),
    );
    noContent(res);
  }),
);
