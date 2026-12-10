import fs from 'node:fs/promises';
import path from 'node:path';
import { CustomAttributeFilter } from '../promotionFilter.js';
import { describeError } from '../httpError.js';

interface FieldBinding {
  phrase: string;
  field: string;
}

const bindings = new Map<string, string>();
let loaded = false;

function bindingFile(): string {
  return path.join(process.cwd(), 'data', 'chat-sessions', 'field-bindings.json');
}

function phraseKey(phrase: string): string {
  return phrase.trim().toLowerCase().replace(/\s+/g, ' ');
}

async function ensureLoaded(): Promise<void> {
  if (loaded) return;
  loaded = true;
  try {
    const parsed = JSON.parse(await fs.readFile(bindingFile(), 'utf8')) as FieldBinding[];
    if (!Array.isArray(parsed)) return;
    for (const row of parsed) {
      if (row && typeof row.phrase === 'string' && typeof row.field === 'string') {
        const key = phraseKey(row.phrase);
        if (key && row.field.trim()) bindings.set(key, row.field.trim());
      }
    }
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
    if (code !== 'ENOENT') console.warn('[chat] could not read field memory:', describeError(err));
  }
}

async function persist(): Promise<void> {
  const file = bindingFile();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const rows = [...bindings.entries()].map(([phrase, field]) => ({ phrase, field }));
  await fs.writeFile(file, JSON.stringify(rows), 'utf8');
}

/** Map a phrase the user already confirmed onto the field they picked. */
export function bindRememberedFields(
  filters: CustomAttributeFilter[] | undefined,
  known: ReadonlyMap<string, string>
): CustomAttributeFilter[] | undefined {
  if (!filters?.length) return filters;
  return filters.map((filter) => {
    const field = known.get(phraseKey(filter.attribute));
    if (!field || field.toLowerCase() === filter.attribute.toLowerCase()) return filter;
    return { ...filter, attribute: field, resolvedKey: field, resolvedScore: 100 };
  });
}

export async function applyRememberedFields(
  filters: CustomAttributeFilter[] | undefined
): Promise<CustomAttributeFilter[] | undefined> {
  await ensureLoaded();
  return bindRememberedFields(filters, bindings);
}

export async function rememberFieldBinding(phrase: string, field: string): Promise<void> {
  const key = phraseKey(phrase);
  const cleanField = field.trim();
  if (!key || !cleanField || key === cleanField.toLowerCase()) return;
  await ensureLoaded();
  bindings.set(key, cleanField);
  try {
    await persist();
  } catch (err) {
    console.warn('[chat] could not save field memory:', describeError(err));
  }
}
