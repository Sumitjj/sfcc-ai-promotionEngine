import {
  CustomAttributeFilter,
  FilteredPromotionSearchResult,
  PromotionListIntent,
} from './promotionFilter.js';
import { attributeMatchBand } from './promoAttributeCatalog.js';
import { ClauseAudit } from './promoFieldProfile.js';
import { PromotionRecord } from './scapiClient.js';
export interface DirectQueryFormatContext {
  parseSource: 'heuristic' | 'llm' | 'fallback';
  clauseAudits?: ClauseAudit[];
  sourceIds?: string[];
}

export const INSUFFICIENT_VERIFIED_DATA = 'Insufficient verified data';

function promoName(p: PromotionRecord): string {
  if (typeof p.name === 'string') return p.name;
  return p.name?.default || '(no display name)';
}

function operatorLabel(op: CustomAttributeFilter['operator']): string {
  const labels: Record<string, string> = {
    false_or_unset: 'False or not configured',
    unset_only: 'Not configured / unset',
    not_exists: 'Not configured / unset',
    true_only: 'True / enabled',
    false_only: 'False',
    exists: 'Is set',
    equals: 'Equals',
    not_equals: 'Not equals',
    contains: 'Contains',
    not_contains: 'Does not contain',
    starts_with: 'Starts with',
    ends_with: 'Ends with',
    before: 'Before',
    after: 'After',
    between: 'Between',
  };
  return labels[op] ?? op;
}

export function describeCustomFilterLine(f: CustomAttributeFilter): string {
  const requested = f.attribute ? `\`${f.attribute}\`` : 'the requested field';
  const band = attributeMatchBand(f.resolvedScore);
  const apiKey = f.resolvedKey
    ? band === 'exact'
      ? `\`${f.resolvedKey}\``
      : `\`${f.resolvedKey}\` (${band} match for ${requested})`
    : `${requested} _(no matching system or custom attribute)_`;
  const label = f.resolvedKey && f.resolvedKey !== f.attribute ? `\`${f.attribute}\`` : apiKey;
  const match =
    f.resolvedKey && f.resolvedKey !== f.attribute && band === 'exact'
      ? ` (mapped from ${label})`
      : '';
  const samples =
    f.catalogSampleValues?.length && f.resolvedKey
      ? ` — sample values on site: ${f.catalogSampleValues.join(', ')}`
      : '';
  const valuePart =
    f.value !== undefined && f.operator !== 'false_or_unset' && f.operator !== 'unset_only'
      ? ` → \`${String(f.value)}${f.valueTo ? ` to ${f.valueTo}` : ''}\``
      : '';
  return `- **${operatorLabel(f.operator)}** on ${apiKey}${match}${valuePart}${samples}`;
}

function fieldPreview(value: unknown): string {
  if (value == null || value === '') return 'unset';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const text = String(value);
    return text.length > 80 ? `${text.slice(0, 77)}…` : text;
  }
  if (Array.isArray(value)) return value.slice(0, 4).map((item) => fieldPreview(item)).join(', ') || 'unset';
  if (typeof value === 'object' && 'default' in value) return fieldPreview((value as { default?: unknown }).default);
  return 'set';
}

function matchedValueLines(
  promotions: PromotionRecord[],
  filters: CustomAttributeFilter[],
  detailFields: string[] = []
): string[] {
  const keys = [
    ...new Set([
      ...filters.map((filter) => filter.resolvedKey).filter((key): key is string => Boolean(key)),
      ...detailFields,
    ]),
  ].slice(0, 6);
  if (!keys.length || !promotions.length) return [];
  const lines = promotions.slice(0, 12).map((promo) => {
    const bits = keys.map((key) => `${key}=${fieldPreview(promo[key])}`);
    return `- \`${promo.id || 'promotion'}\` — ${bits.join(', ')}`;
  });
  if (promotions.length > 12) lines.push(`- ${promotions.length - 12} more are in the catalog.`);
  return lines;
}

function enabledSplit(promotions: PromotionRecord[]): { enabled: number; disabled: number } {
  let enabled = 0;
  let disabled = 0;
  for (const p of promotions) {
    if (p.enabled) enabled += 1;
    else disabled += 1;
  }
  return { enabled, disabled };
}

/** Short assistant message for chat; full rows live in the explorer panel. */
export function formatDirectQueryReplyBrief(
  intent: PromotionListIntent,
  search: FilteredPromotionSearchResult,
  ctx: DirectQueryFormatContext
): string {
  const { promotions, returnedCount, totalInSite } = search;
  const split = enabledSplit(promotions);

  const openers: string[] = [];

  if (intent.kind === 'inspect' && promotions.length === 1) {
    const p = promotions[0];
    openers.push(
      `Located **${promoName(p)}** (\`${p.id}\`) — ${p.enabled ? 'enabled' : 'disabled'}, class **${p.promotionClass || '—'}**.`,
      'Open the catalog on the left for full fields and actions.'
    );
  } else if (intent.kind === 'count' || intent.emphasis === 'count') {
    openers.push(
      `**${returnedCount}** promotion${returnedCount === 1 ? '' : 's'} match your criteria (${totalInSite} on site).`,
      `In that set: **${split.enabled}** enabled, **${split.disabled}** disabled.`
    );
  } else if (intent.kind === 'audit') {
    const byClass = { product: 0, order: 0, shipping: 0, other: 0 };
    for (const p of promotions) {
      const cls = String(p.promotionClass || 'other');
      if (cls in byClass) byClass[cls as keyof typeof byClass] += 1;
      else byClass.other += 1;
    }
    openers.push(
      `Audit complete — **${returnedCount}** promotion${returnedCount === 1 ? '' : 's'} in scope (${totalInSite} on site).`,
      `Enabled **${split.enabled}**, disabled **${split.disabled}**. Product **${byClass.product}**, order **${byClass.order}**, shipping **${byClass.shipping}**.`
    );
  } else if (returnedCount === 0) {
    openers.push('No promotions matched that request.');
  } else {
    openers.push(
      `Found **${returnedCount}** promotion${returnedCount === 1 ? '' : 's'} (${totalInSite} on site).`,
      `In that set: **${split.enabled}** enabled, **${split.disabled}** disabled.`
    );
  }

  if (returnedCount > 0 && !(intent.kind === 'inspect' && promotions.length === 1)) {
    openers.push('Matching promotions are listed in the **catalog panel** on the left.');
  }

  const criteria: string[] = [];
  if (intent.match === 'or') criteria.push('combine clauses with **or**');
  if (intent.sort?.field) {
    criteria.push(`sort: **${intent.sort.resolvedKey || intent.sort.field}** ${intent.sort.direction}`);
  }
  if (intent.statusFilter && intent.statusFilter !== 'all') {
    criteria.push(`status: **${intent.statusFilter}**`);
  }
  if (intent.scheduleFilter === 'active_now') criteria.push('schedule: **running now**');
  if (intent.scheduleFilter === 'upcoming') criteria.push('schedule: **upcoming**');
  if (intent.scheduleFilter === 'expired') criteria.push('schedule: **expired**');
  if (intent.classFilter && intent.classFilter !== 'all') {
    criteria.push(`class: **${intent.classFilter}**`);
  }
  if (intent.textSearch) {
    criteria.push(`search: "${intent.textSearch}"`);
  }
  for (const f of intent.customAttributeFilters ?? []) {
    criteria.push(describeCustomFilterLine(f).replace(/^- /, ''));
  }

  const parts = [...openers];
  if (criteria.length) {
    parts.push(['**Filters applied**', '', ...criteria.map((c) => `- ${c}`)].join('\n'));
  }
  const evidence = matchedValueLines(promotions, intent.customAttributeFilters ?? [], intent.detailFields ?? []);
  if (evidence.length) {
    parts.push(['**Matched values**', ...evidence].join('\n'));
  }
  if (ctx.parseSource !== 'llm') {
    parts.push('_The field plan was parsed on the server without the model._');
  }
  if (ctx.clauseAudits?.length) {
    parts.push(
      [
        '**Verified against the loaded SCAPI promotions**',
        ...ctx.clauseAudits.map((audit) => {
          const band = audit.band ? ` (${audit.band})` : '';
          return `- ${audit.label}${band}: **${audit.count}** of ${audit.of}`;
        }),
      ].join('\n')
    );
  }
  if (ctx.sourceIds?.length) {
    const shown = ctx.sourceIds.slice(0, 15).map((id) => `- \`${id}\``);
    if (ctx.sourceIds.length > 15) shown.push(`- ${ctx.sourceIds.length - 15} more promotion ids are in the catalog.`);
    parts.push(['**Sources**', ...shown].join('\n'));
  }

  return parts.join('\n\n');
}
