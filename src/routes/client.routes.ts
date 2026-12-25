import { Router } from 'express';
import { auditActAs } from '../middleware/act-as-audit';
import { authClient } from '../middleware/auth-client';
import { refuseManagementWrites } from '../middleware/management';
import { userLimiter } from '../middleware/rate-limit';
import { requireClientAdminOrManagement, requireTermsAccepted } from '../middleware/require-role';
import { authProtectedRouter, authRouter } from '../modules/auth/auth.routes';
import { meRouter } from '../modules/auth/me.routes';
import { clientBillingRouter } from '../modules/client-billing/client-billing.routes';
import { companyRouter } from '../modules/company/company.routes';
import { exportsRouter } from '../modules/exports/exports.routes';
import { filesLocalRouter } from '../modules/files/files.routes';
import { bannersRouter } from '../modules/lifecycle/banners.routes';
import { notificationsRouter } from '../modules/notifications/notifications.routes';
import { announcementsClientRouter } from '../modules/platform/announcements.routes';
import { publicRouter } from '../modules/platform/public.routes';
import { plantsRouter } from '../modules/plants/plants.routes';
import { maintenanceOverviewRouter } from '../modules/maintenance/maintenance.routes';
import { omBillingRouter } from '../modules/om-billing/om-billing.routes';
import { overviewRouter, portfolioRouter } from '../modules/insights/insights.routes';

export const clientApiRouter = Router();
clientApiRouter.use('/auth', authRouter);          // public auth endpoints (login, refresh, act-as exchange …)
clientApiRouter.use('/public', publicRouter);
clientApiRouter.use('/files', filesLocalRouter);
clientApiRouter.use(authClient);                   // ── access token required below ──
clientApiRouter.use(userLimiter);                  // SEC-06: 300 requests/min per user
clientApiRouter.use(auditActAs);                   // ACT-04
clientApiRouter.use('/auth', authProtectedRouter); // self-service (change password, 2FA, logout) — allowed for Management too
clientApiRouter.use('/me', meRouter);
clientApiRouter.use(requireTermsAccepted);         // ── accepted Terms required below ──
clientApiRouter.use(refuseManagementWrites);       // ── GR-17: Management users are read-only below ──
clientApiRouter.use('/company/portfolio', requireClientAdminOrManagement, portfolioRouter); // registered before /company (Client Admin only)
clientApiRouter.use('/company', companyRouter);
clientApiRouter.use('/plants', plantsRouter);
clientApiRouter.use('/overview', overviewRouter);
clientApiRouter.use('/notifications', notificationsRouter);
clientApiRouter.use('/exports', exportsRouter);
clientApiRouter.use('/billing', clientBillingRouter);
clientApiRouter.use('/om-billing', omBillingRouter);
clientApiRouter.use('/maintenance', maintenanceOverviewRouter);
clientApiRouter.use('/banners', bannersRouter);
clientApiRouter.use('/announcements', announcementsClientRouter);
