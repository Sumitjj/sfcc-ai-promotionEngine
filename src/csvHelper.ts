import fs from 'node:fs';
import path from 'node:path';
import { PROMOTION_CLASSES, PromotionClass, PromotionInput, UpsertResult, upsertPromotion } from './scapiClient';

/** Minimal RFC 4180-style CSV parser (quoted fields, escaped quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, '');

  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        inQuotes = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((v) => v.trim() !== '')) rows.push(row);
      row = [];
    } else {
      field += c;
    }
  }
  row.push(field);
  if (row.some((v) => v.trim() !== '')) rows.push(row);
  return rows;
}

function parseBool(v: string): boolean | undefined {
  const s = v.trim().toLowerCase();
  if (['true', 'yes', 'y', '1'].includes(s)) return true;
  if (['false', 'no', 'n', '0'].includes(s)) return false;
  return undefined;
}

export interface CsvRowIssue {
  line: number;
  promotionId?: string;
  message: string;
}

export function rowsToPromotions(rows: string[][]): { items: { line: number; input: PromotionInput }[]; issues: CsvRowIssue[] } {
  const items: { line: number; input: PromotionInput }[] = [];
  const issues: CsvRowIssue[] = [];
  if (rows.length < 2) {
    issues.push({ line: 1, message: 'CSV needs a header row and at least one data row.' });
    return { items, issues };
  }

  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (name: string) => header.indexOf(name.toLowerCase());
  const required = ['promotionid', 'name', 'promotionclass', 'enabled'];
  const missing = required.filter((r) => col(r) === -1);
  if (missing.length) {
    issues.push({ line: 1, message: `Missing required column(s): ${missing.join(', ')}` });
    return { items, issues };
  }

  rows.slice(1).forEach((r, idx) => {
    const line = idx + 2;
    const get = (name: string) => (col(name) >= 0 ? (r[col(name)] ?? '').trim() : '');
    const promotionId = get('promotionId');
    const cls = get('promotionClass').toLowerCase() as PromotionClass;
    const enabled = parseBool(get('enabled'));

    if (!promotionId) return void issues.push({ line, message: 'promotionId is empty.' });
    if (!PROMOTION_CLASSES.includes(cls))
      return void issues.push({ line, promotionId, message: `promotionClass "${get('promotionClass')}" is invalid (use ${PROMOTION_CLASSES.join('/')}).` });
    if (enabled === undefined)
      return void issues.push({ line, promotionId, message: `enabled "${get('enabled')}" is invalid (use true/false).` });

    items.push({
      line,
      input: {
        promotionId,
        name: get('name'),
        promotionClass: cls,
        enabled,
        siteId: get('siteId') || undefined,
        calloutMsg: get('calloutMsg') || undefined,
        details: get('details') || undefined,
        startDate: get('startDate') || undefined,
        endDate: get('endDate') || undefined,
      },
    });
  });

  return { items, issues };
}

/** Resolve a CSV path, restricted to the project folder and .csv files. */
export function resolveCsvPath(root: string, requested: string): string {
  const full = path.resolve(root, requested);
  if (!full.startsWith(root + path.sep) || path.extname(full).toLowerCase() !== '.csv') {
    throw new Error('CSV path must be a .csv file inside the promotion-agent-tool folder.');
  }
  if (!fs.existsSync(full)) throw new Error(`CSV file not found: ${requested}`);
  return full;
}

export interface CsvRunSummary {
  file: string;
  totalRows: number;
  succeeded: number;
  failed: number;
  validationIssues: CsvRowIssue[];
  results: { line: number; promotionId: string; ok: boolean; status: number; error?: string }[];
}

/** Process a CSV row-by-row. One bad row never stops the rest. */
export async function processPromotionsCsv(root: string, requested: string): Promise<CsvRunSummary> {
  const full = resolveCsvPath(root, requested);
  const { items, issues } = rowsToPromotions(parseCsv(fs.readFileSync(full, 'utf8')));

  const results: CsvRunSummary['results'] = [];
  for (const { line, input } of items) {
    const r: UpsertResult = await upsertPromotion(input);
    results.push({ line, promotionId: input.promotionId, ok: r.ok, status: r.status, error: r.error });
  }

  const succeeded = results.filter((r) => r.ok).length;
  return {
    file: path.relative(root, full),
    totalRows: items.length + issues.filter((i) => i.line > 1).length,
    succeeded,
    failed: results.length - succeeded,
    validationIssues: issues,
    results,
  };
}
