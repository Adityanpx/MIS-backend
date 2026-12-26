import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { clientCtx } from '../../lib/context';
import { forbidden, notFound } from '../../lib/errors';
import { asyncHandler, created, ok } from '../../lib/http';
import { requestMeta } from '../../lib/request-meta';
import { parseBody, parseParams } from '../../lib/validate';
import { accountState } from '../../middleware/account-state';
import { plantAccess } from '../../middleware/plant-access';
import { requireClientAdmin } from '../../middleware/require-role';
import { uuid } from '../../shared/schemas/common';
import * as m from '../../shared/schemas/maintenance';
import * as svc from './maintenance.service';

const h = (fn: (req: Request, res: Response) => Promise<unknown>) => asyncHandler(fn);
const idP = z.object({ plantId: uuid, id: uuid });
const P = (req: Request) => {
  if (!req.plant) throw notFound('Plant');
  return req.plant;
};

/** Everything the overview's maintenance sections show, for every plant the user can see. */
export const maintenanceOverviewRouter = Router();
maintenanceOverviewRouter.get('/', accountState('read'), h(async (req, res) => ok(res, await svc.getMaintenance(clientCtx(req)))));

/** Plant roles that record work. The Client Admin passes plantAccess for every plant. */
const write: RequestHandler[] = [plantAccess(['editor', 'checker', 'verifier']), accountState('write')];
/** Recording a new breakdown and asking for a register change belong to the plant's own staff. */
const plantStaffOnly: RequestHandler = (req, _res, next) =>
  next(req.plant?.myRole === 'client_admin' ? forbidden('FORBIDDEN_ROLE', 'Plant staff record this; you review it.') : undefined);
const admin: RequestHandler[] = [plantAccess([]), requireClientAdmin, accountState('write')];

export const maintenanceRouter = Router({ mergeParams: true });

maintenanceRouter.post('/equipment', ...write, h(async (req, res) =>
  created(res, await svc.createEquipment(clientCtx(req), P(req), parseBody(req, m.equipmentBody), requestMeta(req)))));
maintenanceRouter.post('/equipment/batch', ...write, h(async (req, res) =>
  created(res, await svc.createEquipmentBatch(clientCtx(req), P(req), parseBody(req, m.equipmentBatchBody), requestMeta(req)))));
maintenanceRouter.patch('/equipment/:id', ...admin, h(async (req, res) =>
  ok(res, await svc.updateEquipment(clientCtx(req), P(req), parseParams(req, idP).id, parseBody(req, m.equipmentBody), requestMeta(req)))));
maintenanceRouter.post('/equipment/:id/requests', ...write, plantStaffOnly, h(async (req, res) =>
  created(res, await svc.requestEquipmentEdit(clientCtx(req), P(req), parseParams(req, idP).id, parseBody(req, m.equipmentRequestBody), requestMeta(req)))));
maintenanceRouter.post('/equipment-requests/:id/decision', ...admin, h(async (req, res) =>
  ok(res, await svc.decideEquipmentRequest(clientCtx(req), P(req), parseParams(req, idP).id, parseBody(req, m.equipmentDecisionBody), requestMeta(req)))));

maintenanceRouter.post('/breakdowns', ...write, plantStaffOnly, h(async (req, res) =>
  created(res, await svc.createBreakdown(clientCtx(req), P(req), parseBody(req, m.breakdownBody), requestMeta(req)))));
maintenanceRouter.patch('/breakdowns/:id', ...write, h(async (req, res) =>
  ok(res, await svc.updateBreakdown(clientCtx(req), P(req), parseParams(req, idP).id, parseBody(req, m.breakdownBody), requestMeta(req)))));
maintenanceRouter.post('/breakdowns/:id/actions', ...write, h(async (req, res) =>
  created(res, await svc.createAction(clientCtx(req), P(req), parseParams(req, idP).id, parseBody(req, m.actionBody), requestMeta(req)))));
maintenanceRouter.patch('/breakdown-actions/:id', ...write, h(async (req, res) =>
  ok(res, await svc.updateAction(clientCtx(req), P(req), parseParams(req, idP).id, parseBody(req, m.actionBody), requestMeta(req)))));

maintenanceRouter.post('/pm/equipment', ...write, h(async (req, res) =>
  created(res, await svc.createPmEquipment(clientCtx(req), P(req), parseBody(req, m.pmEquipmentBody), requestMeta(req)))));
maintenanceRouter.post('/pm/source-plan', ...write, h(async (req, res) =>
  created(res, await svc.copySourcePlan(clientCtx(req), P(req), parseBody(req, m.pmSourcePlanBody), requestMeta(req)))));
maintenanceRouter.put('/pm/actions', ...write, h(async (req, res) =>
  ok(res, await svc.savePmUpdate(clientCtx(req), P(req), parseBody(req, m.pmUpdateBody), requestMeta(req)))));
