import { z } from 'zod';
import { isoDate } from './common';

export const COMPLIANCE_KINDS = [
  'bank_guarantee', 'insurance', 'cto', 'cte', 'labour_licence', 'factory_licence',
] as const;
export const COMPLIANCE_COPY_TYPES = ['original', 'renewal', 'amendment', 'new'] as const;
export const COMPLIANCE_APPLICABILITY = ['applicable', 'not_applicable'] as const;

const money = z.coerce.number().min(0).max(999999999999.99).optional();
const text = (max: number) => z.string().trim().max(max).optional();

export const complianceRecordBody = z.object({
  kind: z.enum(COMPLIANCE_KINDS),
  document: z.string().trim().min(1).max(200),
  copyType: z.enum(COMPLIANCE_COPY_TYPES).default('original'),
  authority: text(200),
  bgNumber: text(80),
  bgValue: money,
  policyNumber: text(80),
  sumAssuredValue: money,
  premiumAmount: money,
  personsInsuredNo: z.coerce.number().int().min(0).max(100000).optional(),
  validFrom: isoDate.optional(),
  expiry: isoDate.optional(),
  applicability: z.enum(COMPLIANCE_APPLICABILITY).default('applicable'),
  notes: text(1000),
}).strict();

/** Editing: every field optional, and the optional ones may be sent as null to clear them (the form lets you blank a field). */
export const compliancePatchBody = z.object({
  document: complianceRecordBody.shape.document,
  copyType: z.enum(COMPLIANCE_COPY_TYPES),
  authority: text(200).nullable(),
  bgNumber: text(80).nullable(),
  bgValue: money.nullable(),
  policyNumber: text(80).nullable(),
  sumAssuredValue: money.nullable(),
  premiumAmount: money.nullable(),
  personsInsuredNo: z.coerce.number().int().min(0).max(100000).nullable(),
  validFrom: isoDate.nullable(),
  expiry: isoDate.nullable(),
  applicability: z.enum(COMPLIANCE_APPLICABILITY),
  notes: text(1000).nullable(),
}).partial().strict();
