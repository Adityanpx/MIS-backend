import { Router } from 'express';
import { clientCtx } from '../../lib/context';
import { asyncHandler, created, ok } from '../../lib/http';
import { pageMeta } from '../../lib/pagination';
import { requestMeta } from '../../lib/request-meta';
import { parseBody, parseQuery } from '../../lib/validate';
import { accountState } from '../../middleware/account-state';
import { forbidManagement } from '../../middleware/require-role';
import * as om from '../../shared/schemas/om-billing';
import * as svc from './om-billing.service';

export const omBillingRouter = Router();
const h = (fn: Parameters<typeof asyncHandler>[0]) => asyncHandler(fn);

/**
 * O&M Billing routes — tenant-level, not plant-scoped.
 * Both Client Admin and Plant Managers (editors) can read; they can also create/edit.
 * Management users (read-only) are blocked from writes by refuseManagementWrites middleware upstream.
 */

// ── Bills ──
omBillingRouter.get('/bills', accountState('read'), h(async (req, res) => {
  const ctx = clientCtx(req);
  const q = parseQuery(req, om.omBillListQuery);
  const r = await svc.listBills(ctx, q);
  ok(res, r.items, pageMeta(q, r.total));
}));

omBillingRouter.get('/bills/:id', accountState('read'), h(async (req, res) => {
  const ctx = clientCtx(req);
  ok(res, await svc.getBill(ctx, req.params.id!));
}));

omBillingRouter.post('/bills', forbidManagement, accountState('write'), h(async (req, res) => {
  const ctx = clientCtx(req);
  const body = parseBody(req, om.omBillCreateBody);
  created(res, await svc.createBill(ctx, body, requestMeta(req)));
}));

omBillingRouter.patch('/bills/:id', forbidManagement, accountState('write'), h(async (req, res) => {
  const ctx = clientCtx(req);
  const body = parseBody(req, om.omBillPatchBody);
  ok(res, await svc.patchBill(ctx, req.params.id!, body, requestMeta(req)));
}));

// ── Payments ──
omBillingRouter.get('/payments', accountState('read'), h(async (req, res) => {
  const ctx = clientCtx(req);
  const q = parseQuery(req, om.omPaymentListQuery);
  const r = await svc.listPayments(ctx, q);
  ok(res, r.items, pageMeta(q, r.total));
}));

omBillingRouter.post('/payments', forbidManagement, accountState('write'), h(async (req, res) => {
  const ctx = clientCtx(req);
  const body = parseBody(req, om.omPaymentCreateBody);
  created(res, await svc.createPayment(ctx, body, requestMeta(req)));
}));

omBillingRouter.patch('/payments/:id', forbidManagement, accountState('write'), h(async (req, res) => {
  const ctx = clientCtx(req);
  const body = parseBody(req, om.omPaymentPatchBody);
  ok(res, await svc.patchPayment(ctx, req.params.id!, body, requestMeta(req)));
}));

// ── Summary / Aging ──
omBillingRouter.get('/summary', accountState('read'), h(async (req, res) => {
  const ctx = clientCtx(req);
  const q = parseQuery(req, om.omSummaryQuery);
  ok(res, await svc.getSummary(ctx, q));
}));

// ── Plant-wise detail: ledger, bill register, payment register, outstanding bills, per plant ──
omBillingRouter.get('/detail', accountState('read'), h(async (req, res) => {
  const ctx = clientCtx(req);
  const q = parseQuery(req, om.omSummaryQuery);
  ok(res, await svc.getDetail(ctx, q));
}));

// ── Ledger ──
omBillingRouter.get('/ledger', accountState('read'), h(async (req, res) => {
  const ctx = clientCtx(req);
  const q = parseQuery(req, om.omSummaryQuery);
  ok(res, await svc.getLedger(ctx, q));
}));
