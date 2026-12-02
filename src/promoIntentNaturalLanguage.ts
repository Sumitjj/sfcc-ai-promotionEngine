import { CustomAttributeFilter } from './promotionFilter';

const ATTRIBUTE_LABEL_ALIASES: Record<string, string> = {
  'promo type': 'promoType',
  'promotion type': 'promoType',
  'promotype': 'promoType',
  'promo channel': 'promoChannel',
  'promotion channel': 'promoChannel',
};

function labelToAttributeSlug(label: string): string {
  const trimmed = label.trim().replace(/\s+/g, ' ');
  const alias = ATTRIBUTE_LABEL_ALIASES[trimmed.toLowerCase()];
  if (alias) return alias;

  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  return words
    .map((w, i) => {
      const clean = w.replace(/[^a-zA-Z0-9]/g, '');
      if (!clean) return '';
      if (i === 0) return clean.charAt(0).toLowerCase() + clean.slice(1);
      return clean.charAt(0).toUpperCase() + clean.slice(1);
    })
    .join('');
}

export function normalizeAttributeFilterValue(raw: string): string {
  let v = String(raw ?? '').trim();
  v = v.replace(/^["']|["']$/g, '');
  v = v.replace(/\s+only$/i, '').trim();
  return v;
}

const SKIP_ATTRIBUTE_LABELS =
  /^(promotions?|the|all|any|those|these|my|site|sfcc|commerce)\b/i;

function dedupeCustomAttributeFilters(filters: CustomAttributeFilter[]): CustomAttributeFilter[] {
  const byAttribute = new Map<string, CustomAttributeFilter>();
  for (const f of filters) {
    const prev = byAttribute.get(f.attribute);
    if (!prev) {
      byAttribute.set(f.attribute, f);
      continue;
    }
    const nextLen = String(f.value ?? '').length;
    const prevLen = String(prev.value ?? '').length;
    if (nextLen >= prevLen) {
      byAttribute.set(f.attribute, f);
    }
  }
  return [...byAttribute.values()];
}

/**
 * Parses phrases like "promo type as App only", "with region equals US",
 * without requiring users to type c_promoType.
 */
function parseBooleanCustomAttributeFilters(text: string, seen: Set<string>): CustomAttributeFilter[] {
  const filters: CustomAttributeFilter[] = [];
  const boolPattern =
    /\b(?:with|where|having)\s+(?:the\s+)?([a-z][\w\s]{0,48}?)\s+is\s+(enabled|disabled|on|off|true|false|yes|no|active|inactive)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = boolPattern.exec(text)) !== null) {
    const label = match[1]?.trim() ?? '';
    const rawFlag = match[2]?.trim().toLowerCase() ?? '';
    if (!label || SKIP_ATTRIBUTE_LABELS.test(label)) continue;

    const attribute = labelToAttributeSlug(label);
    if (!attribute) continue;

    const value =
      ['enabled', 'on', 'true', 'yes', 'active'].includes(rawFlag) ? true : false;

    const key = `${attribute}|bool|${value}`;
    if (seen.has(key)) continue;
    seen.add(key);

    filters.push({
      attribute,
      operator: 'equals',
      value,
      valueKind: 'boolean',
    });
  }
  return filters;
}

export function messageLooksLikeCustomAttributeClause(text: string): boolean {
  return (
    /\b(?:with|where|having)\s+(?:the\s+)?[a-z][\w\s]{1,40}?\s+is\s+(?:enabled|disabled|on|off|true|false)/i.test(
      text
    ) ||
    /\b(?:with|where|having)\s+(?:the\s+)?[a-z]/i.test(text) ||
    /\bc_[a-z]/i.test(text)
  );
}

export function parseNaturalLanguageCustomFilters(text: string): CustomAttributeFilter[] {
  const filters: CustomAttributeFilter[] = [];
  const seen = new Set<string>();

  filters.push(...parseBooleanCustomAttributeFilters(text, seen));

  const patterns: RegExp[] = [
    /\b(?:with|where|having)\s+(?:the\s+)?([a-z][\w\s]{0,48}?)\s+(?:as|is|equals?|=\s*|:)\s*["']?([A-Za-z][\w\s-]*(?:\s+only)?)["']?(?=[\s.?!,;]|$)/gi,
    /\bfind\s+(?:the\s+)?promotions?\s+with\s+([a-z][\w\s]{0,48}?)\s+(?:as|is|equals?)\s*["']?([A-Za-z][\w\s-]*(?:\s+only)?)["']?(?=[\s.?!,;]|$)/gi,
  ];

  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    const re = new RegExp(pattern.source, pattern.flags);
    while ((match = re.exec(text)) !== null) {
      const label = match[1]?.trim() ?? '';
      const rawValue = match[2]?.trim() ?? '';
      if (!label || !rawValue) continue;
      if (SKIP_ATTRIBUTE_LABELS.test(label)) continue;
      if (/\bpromotion\s+class\b/i.test(label)) continue;
      if (/^(enabled|disabled|active|inactive)$/i.test(rawValue)) continue;

      const attribute = labelToAttributeSlug(label);
      if (!attribute) continue;

      const value = normalizeAttributeFilterValue(rawValue);
      if (value.length < 2 && rawValue.replace(/\s+only$/i, '').length >= 2) continue;

      const key = `${attribute}=${value}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const operator: CustomAttributeFilter['operator'] = /\bcontains?\b/i.test(
        match[0]
      )
        ? 'contains'
        : 'equals';

      filters.push({ attribute, operator, value });
    }
  }

  return dedupeCustomAttributeFilters(filters);
}