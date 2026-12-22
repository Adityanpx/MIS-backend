/**
 * Statutory-compliance document codes: a line-for-line port of the client's reference dashboard
 * (complianceCodePrefix / allocateComplianceBase / nextComplianceCode / findComplianceSource / ensureComplianceCodes).
 * Pure and framework-free: the server uses it to stamp codes, the web uses it to preview the same code in the form.
 *
 * Shape of a code:  <PREFIX>-<NN>-<SUFFIX>   e.g. BG-01-ORIGNAL, WC-01-R1, FIRE-01-A2, BG-05-N1
 *   base   = <PREFIX>-<NN>  (one "document family"; every copy of one document shares it)
 *   suffix = ORIGNAL | R<n> (Renewal) | A<n> (Amendment) | N<n> (New)
 * "ORIGNAL" (sic) is the client's spelling and is kept on purpose so codes match their documents.
 */

export type ComplianceCodeCopyType = 'original' | 'renewal' | 'amendment' | 'new';

/** The fields of a compliance record that code generation reads. Dates are 'YYYY-MM-DD', updatedAt is ISO. */
export interface CodeRecord {
  id: string;
  kind: string;
  document: string;
  copyType: ComplianceCodeCopyType;
  codeBase: string | null;
  codeNo: string | null;
  validFrom: string | null;
  expiry: string | null;
  updatedAt: string | null;
  createdAt?: string | null;
}

const WC_RE = /workm[ae]n|workers? compensation|\bwc\b/;

/** WC / FIRE are decided by the document name first; then by the card the record sits on. */
export function complianceCodePrefix(kind: string, name: string): string {
  const text = String(name || '').toLowerCase();
  if (WC_RE.test(text)) return 'WC';
  if (/fire/.test(text)) return 'FIRE';
  if (kind === 'bank_guarantee' || /bank guarantee/.test(text)) return 'BG';
  if (kind === 'cto' || /consent to operate/.test(text)) return 'CTO';
  if (kind === 'cte' || /consent to establish/.test(text)) return 'CTE';
  if (kind === 'labour_licence' || /labou?r licen[cs]e/.test(text)) return 'LL';
  if (kind === 'factory_licence' || /factory licen[cs]e/.test(text)) return 'FL';
  if (kind === 'insurance') return 'INS';
  const words = String(name || kind || 'OTH').toUpperCase().match(/[A-Z0-9]+/g) ?? ['OTH'];
  return words.length > 1 ? words.map((w) => w[0]).join('').slice(0, 4) : words[0].slice(0, 4);
}

/** True when the document name is a Workmen Compensation policy (it gets the extra "Persons insured" field). */
export function isWorkmenCompensation(name: string): boolean {
  return WC_RE.test(String(name || '').toLowerCase());
}

/** The family a record belongs to: its stored base, else parsed from its code number. */
export function baseFromRecord(r: Pick<CodeRecord, 'codeBase' | 'codeNo'>): string {
  return r.codeBase || (String(r.codeNo || '').match(/^(.*)-(?:ORIGI?NAL|[RAN]\d+)$/) ?? [])[1] || '';
}

/** Next free family number for this prefix: highest used + 1 (gaps are never refilled), zero-padded to 2. */
export function allocateBase(kind: string, name: string, records: CodeRecord[]): string {
  const prefix = complianceCodePrefix(kind, name);
  const used = records
    .map(baseFromRecord)
    .filter((x) => x.startsWith(`${prefix}-`))
    .map((x) => Number(x.slice(prefix.length + 1)))
    .filter(Number.isFinite);
  return `${prefix}-${String(Math.max(0, ...used) + 1).padStart(2, '0')}`;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Original → BASE-ORIGNAL; Renewal/Amendment/New → BASE-R<n>/A<n>/N<n> with n = highest existing + 1 (ignoring excludeId). */
export function nextCode(base: string, type: ComplianceCodeCopyType, records: CodeRecord[], excludeId = ''): string {
  if (type === 'original') return `${base}-ORIGNAL`;
  const suffix = type === 'amendment' ? 'A' : type === 'new' ? 'N' : 'R';
  const re = new RegExp(`^${escapeRe(base)}-${suffix}(\\d+)$`);
  const used = records
    .filter((r) => r.id !== excludeId && baseFromRecord(r) === base)
    .map((r) => String(r.codeNo || '').match(re))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => Number(m[1]));
  return `${base}-${suffix}${Math.max(0, ...used) + 1}`;
}

const stampOf = (r: Pick<CodeRecord, 'updatedAt' | 'validFrom' | 'expiry'>) => String(r.updatedAt || r.validFrom || r.expiry || '');
const newestFirst = (items: CodeRecord[]) =>
  [...items].sort((a, b) => stampOf(b).localeCompare(stampOf(a)))[0] ?? null;

const normalizeName = (v: string) =>
  String(v || '').toLowerCase().replace(/\b(original|renewal|amendment|new|replacement)\b/g, '').replace(/[^a-z0-9]/g, '');

/**
 * The earlier copy a Renewal/Amendment/New should follow: same card, newest by (updatedAt → validFrom → expiry).
 *  1. exact same document name; 2. same name ignoring case/punctuation/"renewal"-type words;
 *  3. same code prefix, but only if that prefix has exactly one family; otherwise none.
 */
export function findSource(kind: string, name: string, excludeId: string, records: CodeRecord[]): CodeRecord | null {
  const rows = records.filter((r) => r.kind === kind && r.id !== excludeId);
  const exact = newestFirst(rows.filter((r) => r.document === name));
  if (exact) return exact;
  const normalized = normalizeName(name);
  const sameName = newestFirst(rows.filter((r) => normalizeName(r.document) === normalized));
  if (sameName) return sameName;
  const prefix = complianceCodePrefix(kind, name);
  const matching = rows.filter((r) => complianceCodePrefix(r.kind, r.document) === prefix);
  const bases = [...new Set(matching.map(baseFromRecord).filter(Boolean))];
  return bases.length === 1 ? newestFirst(matching) : null;
}

/**
 * What the form's read-only "Document Code Number" shows (refreshComplianceCode).
 *  - editing an existing record (`id`): the family is locked to the record's own base; only the suffix is recomputed
 *  - new Original: always a brand-new family
 *  - new Renewal/Amendment: the family of the matching earlier document, else a brand-new family
 *  - new "New": the matching document's family when there is one, else a brand-new family
 * `records` must be the records of ONE plant (families are per plant). Returns null while the name is empty.
 */
export function previewCode(
  input: { kind: string; document: string; copyType: ComplianceCodeCopyType; id?: string | null },
  records: CodeRecord[],
): { codeBase: string; codeNo: string } | null {
  const name = input.document.trim();
  if (!name) return null;
  const id = input.id ?? '';
  const source = findSource(input.kind, name, id, records);
  let base = '';
  if (id) {
    const current = records.find((r) => r.id === id);
    base = current ? baseFromRecord(current) : '';
    if (!base) base = allocateBase(input.kind, name, records);
  } else if (input.copyType === 'new') {
    base = (source && baseFromRecord(source)) || allocateBase(input.kind, name, records);
  } else if ((input.copyType === 'renewal' || input.copyType === 'amendment') && source) {
    base = baseFromRecord(source) || allocateBase(input.kind, name, records);
  } else {
    base = allocateBase(input.kind, name, records);
  }
  return { codeBase: base, codeNo: nextCode(base, input.copyType, records, id) };
}

/**
 * The client dashboard runs this over every record on every save and load (ensureComplianceCodes):
 * a Renewal/Amendment/New is re-pointed to the family of the newest same-name document, and renumbered inside it.
 * Mutates and returns the same records; `changed` lists the ones whose code moved so the caller can persist them.
 */
export function rebaseCopies(records: CodeRecord[]): CodeRecord[] {
  const changed: CodeRecord[] = [];
  for (const r of records) {
    if (r.copyType === 'original') continue;
    const source = findSource(r.kind, r.document, r.id, records);
    const base = source && baseFromRecord(source);
    if (base && base !== r.codeBase) {
      r.codeBase = base;
      r.codeNo = nextCode(base, r.copyType, records, r.id);
      changed.push(r);
    }
  }
  return changed;
}

/** Of every family, the record a card should count: newest by (updatedAt → validFrom → expiry), ties to the later one. */
export function latestPerDocument<T extends CodeRecord & { plantId?: string }>(records: T[]): T[] {
  const latest = new Map<string, { record: T; stamp: string }>();
  for (const r of records) {
    const key = `${r.plantId ?? ''}|${baseFromRecord(r) || String(r.document || '').trim().toLocaleLowerCase()}`;
    const stamp = stampOf(r).replace(/[^0-9]/g, '');
    const prev = latest.get(key);
    if (!prev || stamp >= prev.stamp) latest.set(key, { record: r, stamp });
  }
  return [...latest.values()].map((x) => x.record);
}
