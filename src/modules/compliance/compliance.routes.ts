import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { clientCtx } from '../../lib/context';
import { notFound } from '../../lib/errors';
import { asyncHandler, created, ok } from '../../lib/http';
import { requestMeta } from '../../lib/request-meta';
import { parseBody, parseParams } from '../../lib/validate';
import { accountState } from '../../middleware/account-state';
import { plantAccess } from '../../middleware/plant-access';
import { uuid } from '../../shared/schemas/common';
import * as c from '../../shared/schemas/compliance';
import { detectFile, uploadSingle } from '../files/upload';
import * as svc from './compliance.service';

export const complianceRouter = Router({ mergeParams: true });
const idP = z.object({ plantId: uuid, id: uuid });
const docP = z.object({ plantId: uuid, id: uuid, docId: uuid });
const P = (req: Request) => {
  if (!req.plant) throw notFound('Plant');
  return req.plant;
};
const h = (fn: (req: Request, res: Response) => Promise<unknown>) => asyncHandler(fn);
const read = [plantAccess('any'), accountState('read')];
const write = [plantAccess(['editor']), accountState('write')];

const DOC_MAX_BYTES = 15 * 1024 * 1024; // 15 MB
const docUpload = uploadSingle('file', DOC_MAX_BYTES);

complianceRouter.get('/compliance', ...read, h(async (req, res) =>
  ok(res, await svc.listCompliance(clientCtx(req), P(req)))));

complianceRouter.post('/compliance', ...write, h(async (req, res) =>
  created(res, await svc.createCompliance(clientCtx(req), P(req), parseBody(req, c.complianceRecordBody), requestMeta(req)))));

complianceRouter.patch('/compliance/:id', ...write, h(async (req, res) =>
  ok(res, await svc.patchCompliance(clientCtx(req), P(req), parseParams(req, idP).id, parseBody(req, c.compliancePatchBody), requestMeta(req)))));

complianceRouter.delete('/compliance/:id', ...write, h(async (req, res) => {
  await svc.deleteCompliance(clientCtx(req), P(req), parseParams(req, idP).id, requestMeta(req));
  ok(res, { deleted: true });
}));

complianceRouter.get('/compliance/:id/documents', ...read, h(async (req, res) =>
  ok(res, await svc.listDocuments(clientCtx(req), P(req), parseParams(req, idP).id))));

complianceRouter.post('/compliance/:id/documents', ...write, docUpload, h(async (req, res) => {
  const file = await detectFile(req.file, ['pdf', 'png', 'jpg']);
  const doc = await svc.addDocument(clientCtx(req), P(req), parseParams(req, idP).id, {
    ext: file.ext, mime: file.mime, buffer: file.buffer, originalName: req.file?.originalname ?? `document.${file.ext}`,
  }, requestMeta(req));
  created(res, doc);
}));

complianceRouter.get('/compliance/:id/documents/:docId/url', ...read, h(async (req, res) => {
  const p = parseParams(req, docP);
  ok(res, { url: await svc.documentUrl(clientCtx(req), P(req), p.id, p.docId) });
}));
