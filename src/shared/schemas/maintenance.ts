import { z } from 'zod';
import {
  ACTION_STATUSES, ACTION_TYPES, BREAKDOWN_STATUSES, CAUSE_CATEGORIES, CRITICALITIES, IMPACTS, PM_FREQUENCIES,
  PM_STATUSES,
} from '../enums';
import { isoDate, uuid } from './common';

const text = (max: number) => z.string().trim().min(1).max(max);
const optional = (max: number) => z.string().trim().max(max).nullish();
/** 'YYYY-MM-DDTHH:MM', plant (IST) wall-clock time, as typed in the form. */
const localDateTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Enter a valid date and time');
const money = z.coerce.number().min(0).max(999_999_999);

export const equipmentBody = z.object({
  type: text(80),
  tag: text(80),
  serial: text(80),
  area: text(80),
  criticality: z.enum(CRITICALITIES),
}).strict();

/** Several units of one equipment name, registered together. */
export const equipmentBatchBody = z.object({
  type: text(80),
  units: z.array(equipmentBody.omit({ type: true })).min(1).max(50),
}).strict();

export const equipmentRequestBody = equipmentBody.extend({ requester: text(120), reason: text(500) }).strict();
export const equipmentDecisionBody = z.object({ decision: z.enum(['approved', 'rejected']), admin: text(120) }).strict();

export const breakdownBody = z.object({
  equipmentId: uuid,
  startedAt: localDateTime,
  status: z.enum(BREAKDOWN_STATUSES),
  priority: z.enum(CRITICALITIES),
  category: z.enum(CAUSE_CATEGORIES),
  impact: z.enum(IMPACTS),
  workOrder: optional(80),
  contractor: optional(150),
  repairStartedAt: localDateTime.nullish(),
  repairFinishedAt: localDateTime.nullish(),
  restoredAt: localDateTime.nullish(),
  rootCause: optional(1000),
  repairPerformed: optional(1000),
  partsCost: money,
  labourCost: money,
  otherCost: money,
}).strict();

export const actionBody = z.object({
  description: text(1000),
  owner: text(120),
  dueDate: isoDate,
  status: z.enum(ACTION_STATUSES),
  type: z.enum(ACTION_TYPES),
  completedOn: isoDate.nullish(),
}).strict();

export const pmEquipmentBody = z.object({
  name: text(120),
  tag: optional(80),
  actions: z.array(z.object({
    part: text(150),
    action: text(500),
    frequency: z.enum(PM_FREQUENCIES),
    firstDue: isoDate,
    owner: text(120),
  }).strict()).min(1).max(5),
}).strict();

export const pmSourcePlanBody = z.object({ startDate: isoDate }).strict();

export const pmUpdateBody = z.object({
  taskId: uuid,
  due: isoDate,
  status: z.enum(PM_STATUSES),
  completedOn: isoDate.nullish(),
  owner: text(120),
  notes: optional(1000),
}).strict();

export type EquipmentInput = z.infer<typeof equipmentBody>;
export type EquipmentBatchInput = z.infer<typeof equipmentBatchBody>;
export type BreakdownInput = z.infer<typeof breakdownBody>;
export type ActionInput = z.infer<typeof actionBody>;
export type PmEquipmentInput = z.infer<typeof pmEquipmentBody>;
export type PmUpdateInput = z.infer<typeof pmUpdateBody>;
