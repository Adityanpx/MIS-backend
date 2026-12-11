import { BASE_CSS, dt, esc, n } from './html';

interface Col { key: string; header: string; std?: string | null; decimals?: number }
type Row = Record<string, string | number | null>;
export interface DailyReport {
  from: string;
  to: string;
  plants: Array<{ name: string; type: string | null; tables: Array<{ title: string; columns: Col[]; rows: Row[]; footer: Row[] }> }>;
}

/** The overview's day-by-day report: every plant, each of its tables, as shown on screen. */
export function dailyReportHtml(r: DailyReport, title: string): string {
  const cell = (c: Col, i: number, row: Row) => {
    const v = row[c.key];
    if (i === 0) return `<td>${/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? dt(String(v)) : esc(v)}</td>`;
    if (typeof v !== 'number') return `<td class="num">${esc(v ?? '')}</td>`;
    return `<td class="num">${n(v, row.date === 'Days with data' ? 0 : (c.decimals ?? 2))}</td>`;
  };
  const line = (cols: Col[], row: Row, foot = false) => `<tr${foot ? ' class="foot"' : ''}>${cols.map((c, i) => cell(c, i, row)).join('')}</tr>`;
  const plants = r.plants.filter((p) => p.tables.length).map((p) => `<section><h2>${esc(p.name)} <span class="muted">${esc(p.type ?? '')}</span></h2>
    ${p.tables.map((t) => `<h3>${esc(t.title)}</h3><table>
      <thead><tr>${t.columns.map((c) => `<th>${esc(c.header)}${c.std ? `<br><small>Standard: ${esc(c.std)}</small>` : ''}</th>`).join('')}</tr></thead>
      <tbody>${t.rows.map((x) => line(t.columns, x)).join('')}${t.footer.map((x) => line(t.columns, x, true)).join('')}</tbody></table>`).join('')}
  </section>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><style>${BASE_CSS}
    @page { size: A4 landscape; margin: 8mm; } body { font-size: 9px; }
    h1 { font-size: 15px; } h2 { font-size: 12px; margin: 10px 0 2px; } h3 { font-size: 10px; margin: 6px 0 3px; }
    td, th { padding: 2px 5px; } tr { break-inside: avoid; } h2, h3 { break-after: avoid; }
    tbody tr:nth-child(even) td { background: #eef2fa; } tr.foot td { background: #cfe2f7; font-weight: 700; }
  </style></head><body>
    <h1>${esc(title)}</h1><div class="muted">${dt(r.from)}${r.from === r.to ? '' : ` – ${dt(r.to)}`}</div>
    ${plants}
  </body></html>`;
}
