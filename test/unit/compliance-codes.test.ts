import {
  complianceCodePrefix, latestPerDocument, previewCode, rebaseCopies, type CodeRecord, type ComplianceCodeCopyType,
} from '../../src/shared/compliance-codes';

let n = 0;
const rec = (o: Partial<CodeRecord> & Pick<CodeRecord, 'kind' | 'document' | 'copyType' | 'codeNo'>): CodeRecord => ({
  id: `r${++n}`, codeBase: null, validFrom: null, expiry: null, updatedAt: null, ...o,
});
/** The client's sample data (sampleComplianceRecords after ensureComplianceCodes). */
const seed = (): CodeRecord[] => [
  rec({ kind: 'bank_guarantee', document: 'Performance Bank Guarantee', copyType: 'original', codeNo: 'BG-01-ORIGNAL', codeBase: 'BG-01', validFrom: '2026-01-01' }),
  rec({ kind: 'insurance', document: 'Workmen Compensation (WC) Policy', copyType: 'original', codeNo: 'WC-01-ORIGNAL', codeBase: 'WC-01', validFrom: '2026-01-01' }),
  rec({ kind: 'insurance', document: 'Fire Insurance Policy', copyType: 'original', codeNo: 'FIRE-01-ORIGNAL', codeBase: 'FIRE-01', validFrom: '2026-01-01' }),
  rec({ kind: 'insurance', document: 'Workmen Compensation (WC) Policy', copyType: 'renewal', codeNo: 'WC-01-R1', codeBase: 'WC-01', validFrom: '2026-12-01' }),
  rec({ kind: 'cto', document: 'Consent to Operate', copyType: 'original', codeNo: 'CTO-01-ORIGNAL', codeBase: 'CTO-01', validFrom: '2026-01-01' }),
];
const code = (records: CodeRecord[], kind: string, document: string, copyType: ComplianceCodeCopyType, id?: string) =>
  previewCode({ kind, document, copyType, id }, records)?.codeNo;
/** Add the way a save does: stamp the code, then run the repair pass. */
function add(records: CodeRecord[], kind: string, document: string, copyType: ComplianceCodeCopyType) {
  const c = previewCode({ kind, document, copyType }, records)!;
  const r = rec({ kind, document, copyType, codeNo: c.codeNo, codeBase: c.codeBase, updatedAt: new Date(Date.now() + records.length * 1000).toISOString() });
  records.push(r);
  rebaseCopies(records);
  return r;
}

describe('compliance codes (port of the client dashboard)', () => {
  it('prefix: name rules (WC, FIRE) beat the card; then the card; INS for other insurance', () => {
    expect(complianceCodePrefix('insurance', 'Workmen Compensation (WC) Policy')).toBe('WC');
    expect(complianceCodePrefix('insurance', 'Fire Insurance Policy')).toBe('FIRE');
    expect(complianceCodePrefix('cto', 'Fire NOC')).toBe('FIRE');
    expect(complianceCodePrefix('insurance', 'Third Party Liability')).toBe('INS');
    expect(['BG', 'CTO', 'CTE', 'LL', 'FL']).toEqual(
      (['bank_guarantee', 'cto', 'cte', 'labour_licence', 'factory_licence'] as const).map((k) => complianceCodePrefix(k, 'x')));
  });

  it('a second Original starts a new family (BG-02-ORIGNAL)', () => {
    expect(code(seed(), 'bank_guarantee', 'Performance Bank Guarantee', 'original')).toBe('BG-02-ORIGNAL');
  });

  it('renewal / amendment / new follow the matching document and count up per suffix', () => {
    const r = seed();
    expect(add(r, 'bank_guarantee', 'Performance Bank Guarantee', 'renewal').codeNo).toBe('BG-01-R1');
    expect(add(r, 'bank_guarantee', 'Performance Bank Guarantee', 'renewal').codeNo).toBe('BG-01-R2');
    expect(add(r, 'bank_guarantee', 'Performance Bank Guarantee', 'amendment').codeNo).toBe('BG-01-A1');
    expect(add(r, 'bank_guarantee', 'Performance Bank Guarantee', 'amendment').codeNo).toBe('BG-01-A2');
    expect(add(r, 'bank_guarantee', 'Performance Bank Guarantee', 'new').codeNo).toBe('BG-01-N1');
    expect(add(r, 'bank_guarantee', 'Performance Bank Guarantee', 'new').codeNo).toBe('BG-01-N2');
  });

  it('an unknown name gets its own family, whatever the copy type', () => {
    const r = seed();
    expect(add(r, 'bank_guarantee', 'Security Deposit BG', 'original').codeNo).toBe('BG-02-ORIGNAL');
    expect(add(r, 'bank_guarantee', 'Totally Different', 'renewal').codeNo).toBe('BG-03-R1');
    expect(add(r, 'bank_guarantee', 'Another One', 'new').codeNo).toBe('BG-04-N1');
    expect(add(r, 'insurance', 'Third Party Liability', 'original').codeNo).toBe('INS-01-ORIGNAL');
  });

  it('seed already has WC-01-R1, so the next WC renewal is R2; fire starts at R1', () => {
    const r = seed();
    expect(add(r, 'insurance', 'Workmen Compensation (WC) Policy', 'renewal').codeNo).toBe('WC-01-R2');
    expect(add(r, 'insurance', 'Fire Insurance Policy', 'renewal').codeNo).toBe('FIRE-01-R1');
  });

  it('editing locks the family and recomputes the suffix, excluding the record itself', () => {
    const r = seed();
    const wcR1 = r.find((x) => x.codeNo === 'WC-01-R1')!;
    const wcOrig = r.find((x) => x.codeNo === 'WC-01-ORIGNAL')!;
    expect(code(r, 'insurance', wcR1.document, 'original', wcR1.id)).toBe('WC-01-ORIGNAL');
    expect(code(r, 'insurance', wcR1.document, 'amendment', wcR1.id)).toBe('WC-01-A1');
    expect(code(r, 'insurance', wcR1.document, 'renewal', wcR1.id)).toBe('WC-01-R1'); // alone → unchanged
    expect(code(r, 'insurance', 'Renamed', 'original', wcOrig.id)).toBe('WC-01-ORIGNAL'); // rename keeps family
    r.push(rec({ kind: 'insurance', document: wcR1.document, copyType: 'renewal', codeNo: 'WC-01-R2', codeBase: 'WC-01' }));
    expect(code(r, 'insurance', wcR1.document, 'renewal', wcR1.id)).toBe('WC-01-R3'); // the client's behaviour: edit R1 with R2 present → R3
  });

  it('saving a second same-name Original re-points the older renewal into the new family (client behaviour)', () => {
    const r = seed();
    add(r, 'insurance', 'Workmen Compensation (WC) Policy', 'original'); // WC-02-ORIGNAL, newest
    expect(r.find((x) => x.copyType === 'renewal')!.codeNo).toBe('WC-02-R1');
  });

  it('empty name → no code', () => {
    expect(previewCode({ kind: 'cto', document: '  ', copyType: 'original' }, seed())).toBeNull();
  });

  it('card counts one document per family: the most recently saved', () => {
    const r = seed();
    const cur = latestPerDocument(r.filter((x) => x.kind === 'insurance'));
    expect(cur.map((x) => x.codeNo).sort()).toEqual(['FIRE-01-ORIGNAL', 'WC-01-R1']);
  });
});
