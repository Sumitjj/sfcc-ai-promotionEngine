import { CustomAttributeFilter } from './promotionFilter.js';

function cleanAttributeLabel(label: string): string {
  return label
    .replace(/\b(attribute|attributes|value|values|field|fields|custom|system|configured|configuration)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeAttributeFilterValue(raw: string): string {
  let v = String(raw ?? '').trim();
  v = v.replace(/^["']|["']$/g, '');
  v = v.replace(/\s+only$/i, '').trim();
  return v;
}

const SKIP_ATTRIBUTE_LABELS =
  /^(promotions?|the|all|any|those|these|my|site|sfcc|commerce)$/i;

export function parseScheduleFilter(message: string): 'active_now' | 'upcoming' | 'expired' | undefined {
  const text = message.toLowerCase();
  if (/\b(expired|already ended|past (?:their |the )?end)\b/.test(text)) return 'expired';
  if (/\b(upcoming|not yet started|starts in the future)\b/.test(text)) return 'upcoming';
  if (/\bscheduled\b/.test(text)) return 'upcoming';
  if (/\b(running|currently active|active now|in effect)\b/.test(text)) return 'active_now';
  if (/\blive\b/.test(text) && /\bpromotions?\b/.test(text)) return 'active_now';
  return undefined;
}

function parseExclusivityFilters(text: string, seen: Set<string>): CustomAttributeFilter[] {
  const specs: Array<[RegExp, string]> = [
    [/\b(?:globally exclusive|global exclusive|exclusivity(?:\s+is|\s+of)?\s+global)\b/i, 'global'],
    [/\b(?:class exclusive|exclusive to class|exclusivity(?:\s+is|\s+of)?\s+class)\b/i, 'class'],
    [/\b(?:no exclusivity|not exclusive|non-exclusive|exclusivity(?:\s+is|\s+of)?\s+(?:no|none))\b/i, 'no'],
  ];
  const filters: CustomAttributeFilter[] = [];
  for (const [pattern, value] of specs) {
    if (!pattern.test(text)) continue;
    const key = `exclusivity=${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    filters.push({ attribute: 'exclusivity', operator: 'equals', value });
  }
  return filters;
}

function isContextOnlyAttribute(name: string): boolean {
  const cleaned = name.replace(/^(and|or|with|where|plus|the)\s+/i, '').trim();
  return /^(campaigns?|coupons?|customer groups?|source codes?(?:\s+groups?)?|assigned promotions?)$/i.test(cleaned);
}

function dedupeCustomAttributeFilters(filters: CustomAttributeFilter[]): CustomAttributeFilter[] {
  const seen = new Set<string>();
  const out: CustomAttributeFilter[] = [];
  for (const filter of filters) {
    const signature = `${filter.attribute}|${filter.operator}|${filter.value ?? ''}|${filter.valueTo ?? ''}`;
    if (seen.has(signature)) continue;
    seen.add(signature);
    out.push(filter);
  }
  return out;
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

    const attribute = cleanAttributeLabel(label);
    if (!attribute || /^(promotions?|they|those|these|that|which)$/i.test(attribute)) continue;

    const value =
      ['enabled', 'on', 'true', 'yes', 'active'].includes(rawFlag) ? true : false;

    const key = `${attribute}|bool|${value}`;
    if (seen.has(key)) continue;
    seen.add(key);

    filters.push({
      attribute,
      operator: value ? 'true_only' : 'false_only',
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

function parsePresenceAttributeFilters(text: string, seen: Set<string>): CustomAttributeFilter[] {
  const filters: CustomAttributeFilter[] = [];
  const patterns = [
    /\bhaving\s+the\s+value\s+of\s+([a-z][\w\s]{0,40}?)(?=\s+and\b|\s+also\b|[.?!,]|$)/gi,
    /\bhave\s+(?:a\s+|the\s+)?value\s+(?:of|for)\s+([a-z][\w\s]{0,40}?)(?=\s+and\b|\s+also\b|[.?!,]|$)/gi,
    /\bconfigured\s+with\s+(?:an?\s+|the\s+)?([a-z][\w\s]{0,40}?)(?=\s+and\b|\s+also\b|[.?!,]|$)/gi,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    const re = new RegExp(pattern.source, pattern.flags);
    while ((match = re.exec(text)) !== null) {
      const attribute = cleanAttributeLabel(match[1] ?? '');
      if (!attribute || SKIP_ATTRIBUTE_LABELS.test(attribute) || isContextOnlyAttribute(attribute)) continue;
      if (attribute.split(/\s+/).length > 4) continue;
      const key = `${attribute}|exists`;
      if (seen.has(key)) continue;
      seen.add(key);
      filters.push({ attribute, operator: 'exists' });
    }
  }
  return filters;
}

const QUESTION_WORDS = new Set([
  'also',
  'want',
  'know',
  'what',
  'show',
  'see',
  'tell',
  'those',
  'these',
  'promotions',
  'promotion',
  'filter',
  'accordingly',
  'i',
  'me',
]);

export function looksLikeFieldPhrase(attribute: string): boolean {
  const words = cleanAttributeLabel(attribute)
    .split(/\s+/)
    .map((word) => word.toLowerCase())
    .filter(Boolean);
  if (!words.length || words.length > 4) return false;
  return !words.some((word) => QUESTION_WORDS.has(word));
}

function fieldIsCompared(message: string, attribute: string): boolean {
  const escaped = attribute.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b${escaped}\\s+(?:is|equals?|=|:|as|contains?)\\s+\\S+`, 'i').test(message);
}

/** Fields the user asked to see, without giving them a comparison value. */
export function parseDetailFields(message: string): string[] {
  const fields: string[] = [];
  const seen = new Set<string>();
  const patterns = [
    /\bwhat\s+is\s+(?:the\s+)?(?:value\s+of\s+)?([a-z][\w\s]{0,40}?)(?=\s+of\s+(?:those|them|these)|\s+for\s+(?:those|them|these)|[.?!,]|$)/gi,
    /\b(?:know|show|include|display)\s+(?:me\s+)?(?:the\s+)?(?:value\s+of\s+)?([a-z][\w\s]{0,40}?)(?=\s+of\s+(?:those|them|these)|\s+for\s+(?:those|them|these)|[.?!,]|$)/gi,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    const re = new RegExp(pattern.source, pattern.flags);
    while ((match = re.exec(message)) !== null) {
      const attribute = cleanAttributeLabel(match[1] ?? '');
      if (!looksLikeFieldPhrase(attribute) || isContextOnlyAttribute(attribute)) continue;
      if (fieldIsCompared(message, attribute)) continue;
      const key = attribute.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      fields.push(attribute);
    }
  }
  return fields;
}

function parseConfiguredAttributeFilters(text: string, seen: Set<string>): CustomAttributeFilter[] {
  const filters: CustomAttributeFilter[] = [];
  const patterns: RegExp[] = [
    /\bhave\s+(?:a\s+|the\s+)?(.+?)\s+attribute\b/gi,
    /\battribute\s+([a-z][\w\s]{1,48}?)\s+(?:is\s+)?(?:configured|set|defined|present)\b/gi,
    /\b(?:with|where|having)\s+(?:a\s+|the\s+)?([a-z][\w\s]{1,48}?)\s+(?:configured|set|defined|present)\b/gi,
  ];

  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    const re = new RegExp(pattern.source, pattern.flags);
    while ((match = re.exec(text)) !== null) {
      const label = (match[1] ?? '')
        .replace(/\b(attribute|value|field|custom|system)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!label || SKIP_ATTRIBUTE_LABELS.test(label)) continue;
      if (/\b(how many|promotions?)\b/i.test(label)) continue;
      const attribute = cleanAttributeLabel(label);
      if (!attribute) continue;
      const key = `${attribute}|exists`;
      if (seen.has(key)) continue;
      seen.add(key);
      const unset = /\b(not|no|without|missing|unset)\b/i.test(match[0]);
      filters.push({
        attribute,
        operator: unset ? 'unset_only' : 'exists',
      });
    }
  }

  return filters;
}

export function parseNaturalLanguageCustomFilters(text: string): CustomAttributeFilter[] {
  const filters: CustomAttributeFilter[] = [];
  const seen = new Set<string>();

  filters.push(...parseBooleanCustomAttributeFilters(text, seen));
  filters.push(...parseExclusivityFilters(text, seen));
  filters.push(...parsePresenceAttributeFilters(text, seen));
  filters.push(...parseConfiguredAttributeFilters(text, seen));

  const patterns: RegExp[] = [
    /\b(?:with|where|having|and|plus|or|,)\s+(?:the\s+)?([a-z][\w\s]{0,48}?)\s+(starts?\s+with|begins?\s+with|ends?\s+with|does\s+not\s+contain|not\s+contains?|is\s+not|not\s+equals?|does\s+not\s+equal|contains?|includes?|mentions?|before|after|as|is|equals?|=\s*|:)\s*["']?([^"'\n,;]+?)["']?(?=\s+(?:and|or|with|where)\b|[\s.?!,]|$)/gi,
    /\bfind\s+(?:the\s+)?promotions?\s+with\s+([a-z][\w\s]{0,48}?)\s+(contains?|includes?|mentions?|as|is|equals?)\s*["']?([^"'\n,;]+?)["']?(?=\s+(?:and|with|where)\b|[\s.?!,]|$)/gi,
  ];

  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    const re = new RegExp(pattern.source, pattern.flags);
    while ((match = re.exec(text)) !== null) {
      const label = match[1]?.trim() ?? '';
      const operatorWord = (match[2] ?? '').trim().toLowerCase();
      const rawValue = match[3]?.trim() ?? '';
      if (!label || !rawValue) continue;
      if (SKIP_ATTRIBUTE_LABELS.test(label)) continue;
      if (/\bpromotion\s+class\b/i.test(label)) continue;
      if (/^(enabled|disabled|active|inactive)$/i.test(rawValue)) continue;

      const attribute = cleanAttributeLabel(label);
      if (!attribute || /^(promotions?|they|those|these|that|which|are)$/i.test(attribute)) continue;
      if (!looksLikeFieldPhrase(attribute)) continue;
      if (/\bvalue\s+of\b/i.test(match[0] ?? '')) continue;

      const value = normalizeAttributeFilterValue(rawValue);
      if (!value || (value.length < 2 && rawValue.replace(/\s+only$/i, '').length >= 2)) continue;
      if (isContextOnlyAttribute(attribute)) continue;
      if (/^(configured|set|defined|present)$/i.test(value)) {
        const existsKey = `${attribute}|exists`;
        if (!seen.has(existsKey)) {
          seen.add(existsKey);
          filters.push({ attribute, operator: 'exists' });
        }
        continue;
      }

      const key = `${attribute}=${value}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const operator = operatorFromWord(operatorWord);
      filters.push({ attribute, operator, value });
    }
  }

  filters.push(...parseDateRangeFilters(text, seen));
  return dedupeCustomAttributeFilters(filters);
}

function operatorFromWord(word: string): CustomAttributeFilter['operator'] {
  const compact = word.replace(/\s+/g, ' ');
  if (/^(starts? with|begins? with)$/.test(compact)) return 'starts_with';
  if (/^ends? with$/.test(compact)) return 'ends_with';
  if (/^(does not contain|not contains?)$/.test(compact)) return 'not_contains';
  if (/^(is not|not equals?|does not equal)$/.test(compact)) return 'not_equals';
  if (compact === 'before') return 'before';
  if (compact === 'after') return 'after';
  if (/^(contains?|includes?|mentions?)$/.test(compact)) return 'contains';
  return 'equals';
}

function parseDateRangeFilters(text: string, seen: Set<string>): CustomAttributeFilter[] {
  const filters: CustomAttributeFilter[] = [];
  const pattern =
    /\b([a-z][\w\s]{0,40}?)\s+between\s+(\d{4}-\d{2}-\d{2}(?:T[^\s,]+)?)\s+and\s+(\d{4}-\d{2}-\d{2}(?:T[^\s,]+)?)/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const attribute = cleanAttributeLabel(match[1] ?? '');
    if (!attribute) continue;
    const key = `${attribute}|between|${match[2]}|${match[3]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    filters.push({ attribute, operator: 'between', value: match[2], valueTo: match[3] });
  }
  return filters;
}

export function sanitizeSpokenFilters(
  message: string,
  filters: CustomAttributeFilter[] | undefined
): CustomAttributeFilter[] | undefined {
  const spoken = parseNaturalLanguageCustomFilters(message);
  const kept = (filters ?? []).filter(
    (filter) => /^c_[a-zA-Z]/.test(filter.attribute.trim()) || looksLikeFieldPhrase(filter.attribute)
  );
  const merged = dedupeCustomAttributeFilters([...spoken, ...kept]);
  const presence = new Set(
    merged
      .filter((filter) => filter.operator === 'exists' || filter.operator === 'unset_only')
      .map((filter) => cleanAttributeLabel(filter.attribute).toLowerCase())
  );
  const usable = merged.filter((filter) => {
    if (filter.operator !== 'equals' && filter.operator !== 'contains') return true;
    const phrase = cleanAttributeLabel(filter.attribute).toLowerCase();
    const value = String(filter.value ?? '');
    if (presence.has(phrase) && (value.length > 40 || value.split(/\s+/).filter(Boolean).length > 6)) return false;
    return true;
  });
  return usable.length ? usable : undefined;
}

export function parseQueryMatch(message: string): 'and' | 'or' | undefined {
  const hasOr = /\s+\bor\s+/i.test(message);
  const hasAnd = /\s+\band\s+/i.test(message);
  if (hasOr && !hasAnd) return 'or';
  if (hasAnd && !hasOr) return 'and';
  return undefined;
}

export function parseQuerySort(message: string): { field: string; direction: 'asc' | 'desc' } | undefined {
  const match = message.match(/\bsort(?:ed)?\s+by\s+([a-z][\w\s]{0,40}?)(?:\s+(asc|desc|ascending|descending))?(?=\s*$|[.?!,])/i);
  if (!match?.[1]) return undefined;
  const field = cleanAttributeLabel(match[1]);
  if (!field) return undefined;
  const direction = /desc/.test((match[2] ?? '').toLowerCase()) ? 'desc' : 'asc';
  return { field, direction };
}