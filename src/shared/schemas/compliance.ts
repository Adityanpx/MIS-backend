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

export const compliancePatchBody = complianceRecordBody.partial().strict();
