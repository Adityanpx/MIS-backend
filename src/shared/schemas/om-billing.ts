import { z } from 'zod';
import { isoDate, uuid } from './common';

/* ------------------------------------------------------------------ constants */

/** Default GST rate (18%). Can be changed per bill. */
export const DEFAULT_GST_RATE = 0.18;

/** Default payment terms: due date = submission date + 45 days. */
export const DEFAULT_DUE_DAYS = 45;

/** Aging buckets (days from due date). */
export const AGING_BUCKETS = [
  { key: '0_90', label: '0–90 days', min: 0, max: 90 },
  { key: '91_180', label: '91–180 days', min: 91, max: 180 },
  { key: '181_270', label: '181–270 days', min: 181, max: 270 },
  { key: '271_365', label: '271–365 days', min: 271, max: 365 },
  { key: 'beyond_365', label: 'Beyond 365 days', min: 366, max: Infinity },
] as const;

/* ------------------------------------------------------------------ bill */

const money = z.coerce.number().min(0).max(999_999_999_999.99);
const optMoney = money.optional();

/** Bill / payment category (the tracker's dropdown). */
export const OM_CATEGORIES = ['O&M', 'PV', 'SD-CLAIM'] as const;
export const omCategory = z.enum(OM_CATEGORIES);

export const omBillCreateBody = z.object({
  plantId: uuid,
  category: omCategory.default('O&M'),
  /** The service period the bill covers. The billing month is the month of serviceFrom. */
  serviceFrom: isoDate,
  serviceTo: isoDate,
  submissionDate: isoDate,
  /** Days after submission the payment falls due (default 45). The due date is submission + dueDays. */
  dueDays: z.coerce.number().int().min(0).max(3650).optional(),
  fixedCharge: money,
  variableCharge: money,
  /** GST rate as a decimal, e.g. 0.18 for 18%. */
  gstRate: z.coerce.number().min(0).max(1).default(DEFAULT_GST_RATE),
  penaltyDeduction: optMoney.default(0),
  sdDeduction: optMoney.default(0),
  withholdDeduction: optMoney.default(0),
  withholdReleased: optMoney.default(0),
  statutoryDeduction: optMoney.default(0),
  otherDeduction: optMoney.default(0),
  /** What the client certified, as typed; null / absent = not certified yet. Short certified is worked out from it. */
  certifiedAmount: money.nullable().optional(),
  notes: z.string().trim().max(1000).optional(),
}).strict().refine((b) => b.serviceTo >= b.serviceFrom, { message: 'Service To must not be before Service From', path: ['serviceTo'] });

export const omBillPatchBody = omBillCreateBody.innerType().omit({ plantId: true }).partial().strict();

/* ------------------------------------------------------------------ payment */

export const omPaymentCreateBody = z.object({
  plantId: uuid,
  category: omCategory.default('O&M'),
  paymentDate: isoDate,
  amount: money,
  reference: z.string().trim().max(200).optional(),
  notes: z.string().trim().max(1000).optional(),
}).strict();

export const omPaymentPatchBody = omPaymentCreateBody.omit({ plantId: true }).partial().strict();

/* ------------------------------------------------------------------ queries */

export const omBillListQuery = z.object({
  plantId: uuid.optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  sort: z.string().optional(),
}).strict();

export const omPaymentListQuery = z.object({
  plantId: uuid.optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  sort: z.string().optional(),
}).strict();

export const omSummaryQuery = z.object({
  plantId: uuid.optional(),
  /** Comma-separated plant ids: the plants the overview has selected. */
  plantIds: z
    .string()
    .transform((s) => s.split(',').filter(Boolean))
    .pipe(z.array(uuid).max(500))
    .optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
}).strict();
