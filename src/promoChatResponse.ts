import {
  CustomAttributeFilter,
  FilteredPromotionSearchResult,
  PromotionListIntent,
  summarizeCustomAttributesForPromo,
} from './promotionFilter';
import { PromotionRecord } from './scapiClient';
export interface DirectQueryFormatContext {
  parseSource: 'heuristic' | 'llm' | 'fallback';
  userMessage?: string;
}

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
  };
  return labels[op] ?? op;
}

export function describeCustomFilterLine(f: CustomAttributeFilter): string {
  const apiKey = f.resolvedKey ? `\`${f.resolvedKey}\`` : '_(unresolved)_';
  const label = f.resolvedKey && f.resolvedKey !== f.attribute ? `\`${f.attribute}\`` : apiKey;
  const match =
    f.resolvedKey && f.resolvedKey !== f.attribute
      ? ` (mapped from ${label}, confidence ${f.resolvedScore ?? '—'})`
      : '';
  const samples =
    f.catalogSampleValues?.length && f.resolvedKey
      ? ` — sample values on site: ${f.catalogSampleValues.join(', ')}`
      : '';
  const valuePart =
    f.value !== undefined && f.operator !== 'false_or_unset' && f.operator !== 'unset_only'
      ? ` → \`${String(f.value)}\``
      : '';
  return `- **${operatorLabel(f.operator)}** on ${apiKey}${match}${valuePart}${samples}`;
}

function buildSummaryTable(
  returnedCount: number,
  totalInSite: number,
  extras?: { label: string; value: string }[]
): string {
  const pct =
    totalInSite > 0 ? `${Math.round((returnedCount / totalInSite) * 1000) / 10}%` : '—';
  const rows = [
    `| Metric | Value |`,
    `| --- | ---: |`,
    `| Matching promotions | **${returnedCount}** |`,
    `| Total on site | ${totalInSite} |`,
    `| Share of catalog | ${pct} |`,
    ...(extras ?? []).map((e) => `| ${e.label} | ${e.value} |`),
  ];
  return rows.join('\n');
}

function buildUnderstandingSection(intent: PromotionListIntent, parseSource: string): string {
  const lines = [
    '| Item | Detail |',
    '| --- | --- |',
    `| Query type | ${intent.kind === 'count' ? 'Count' : intent.kind === 'audit' ? 'Site audit' : intent.kind === 'inspect' ? 'Inspect' : 'List / search'} |`,
    `| Intent parsing | ${parseSource === 'llm' ? 'AI (structured JSON)' : parseSource} |`,
  ];
  if (intent.statusFilter && intent.statusFilter !== 'all') {
    lines.push(`| Promotion status | ${intent.statusFilter} |`);
  }
  if (intent.classFilter && intent.classFilter !== 'all') {
    lines.push(`| Promotion class | ${intent.classFilter} |`);
  }
  if (intent.textSearch) {
    lines.push(`| Text search | "${intent.textSearch}" |`);
  }
  return ['### What we understood', '', ...lines, ''].join('\n');
}

function buildFilterSection(intent: PromotionListIntent): string {
  if (!(intent.customAttributeFilters?.length ?? 0)) {
    return '';
  }
  return [
    '### Custom attribute filters',
    '',
    ...intent.customAttributeFilters!.map(describeCustomFilterLine),
    '',
  ].join('\n');
}

function buildDataNotes(
  search: FilteredPromotionSearchResult,
  intent: PromotionListIntent,
  ctx: DirectQueryFormatContext
): string {
  const notes: string[] = [];
  const { appliedVia, scapiQueryUsed, returnedCount, totalInSite, attributeCatalog, dataSource, cacheVersion } =
    search;

  if (dataSource === 'cache') {
    notes.push(
      `Filtered locally from the **promotion catalog cache** (version \`${cacheVersion ?? 'n/a'}\`, stored in memory/disk/Redis). No SCAPI search call for this turn.`
    );
  } else {
    notes.push(
      scapiQueryUsed
        ? 'SFCC **promotionsSearch** ran with server-side query clauses where applicable.'
        : 'Full catalog loaded via **promotionsSearch** (paginated if needed), then filtered locally.'
    );
  }

  if (appliedVia === 'mixed') {
    notes.push('Standard fields pre-filtered in SCAPI; custom attributes applied after fetch.');
  } else if (appliedVia === 'cache') {
    notes.push('All filters (status, class, text, custom attributes) applied on cached promotion records.');
  }

  if ((intent.customAttributeFilters?.length ?? 0) > 0) {
    notes.push(
      'Custom attribute filters use each promotion object from search hits; **missing keys count as unset** for operators like `false_or_unset`.'
    );
  }

  for (const f of intent.customAttributeFilters ?? []) {
    if (!f.resolvedKey) continue;
    const cat = attributeCatalog?.find((c) => c.key === f.resolvedKey);
    if (cat && cat.promotionCount < totalInSite) {
      notes.push(
        `\`${f.resolvedKey}\` is present on **${cat.promotionCount}** of **${totalInSite}** promotions in search results — others treated as unset.`
      );
    }
    if ((f.resolvedScore ?? 100) < 70) {
      notes.push(
        `Low confidence mapping for \`${f.attribute}\` — verify the BM attribute id or use \`c_…\` in your question.`
      );
    }
  }

  if (returnedCount === 0 && (intent.customAttributeFilters?.length ?? 0) > 0) {
    notes.push(
      '**No matches.** If BM shows data not in search hits, the list API may omit that custom field — use **View** on a promotion in Explorer for the full GET payload.'
    );
  }

  notes.push('Expand **API trace** under this message for raw SCAPI requests and resolved JSON intent.');

  return [
    '### Data & confidence',
    '',
    ...notes.map((n) => `- ${n}`),
    '',
    ctx.parseSource === 'llm'
      ? ''
      : '_Tip: set **GEMINI_API_KEY** for AI intent parsing on complex custom-attribute questions._',
  ]
    .filter(Boolean)
    .join('\n');
}

function formatPromoRow(p: PromotionRecord, includeCustom: boolean): string {
  const status = p.enabled ? 'Enabled' : 'Disabled';
  const name = promoName(p);
  if (!includeCustom) {
    return `| \`${p.id}\` | ${name} | ${p.promotionClass || '—'} | ${status} |`;
  }
  const custom = summarizeCustomAttributesForPromo(p);
  const keys = Object.keys(custom);
  const customCol =
    keys.length === 0 ? '—' : keys.slice(0, 4).map((k) => `${k}=${custom[k]}`).join('; ');
  return `| \`${p.id}\` | ${name} | ${p.promotionClass || '—'} | ${status} | ${customCol} |`;
}

function buildResultsTable(
  promotions: PromotionRecord[],
  returnedCount: number,
  includeCustom: boolean
): string {
  const maxRows = 25;
  const head = includeCustom
    ? `| Promotion ID | Name | Class | Status | Custom attributes |`
    : `| Promotion ID | Name | Class | Status |`;
  const sep = includeCustom
    ? `| --- | --- | --- | --- | --- |`
    : `| --- | --- | --- | --- |`;

  if (returnedCount === 0) {
    return ['### Promotions', '', '_No promotions matched these criteria._', ''].join('\n');
  }

  const rows = promotions.slice(0, maxRows).map((p) => formatPromoRow(p, includeCustom));
  const trunc =
    returnedCount > maxRows
      ? `\n_Showing **${maxRows}** of **${returnedCount}**. Use **Promotions Buddy** or narrow your question._\n`
      : '';

  return ['### Promotions', '', head, sep, ...rows, trunc, ''].join('\n');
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

export function formatDirectQueryReply(
  intent: PromotionListIntent,
  search: FilteredPromotionSearchResult,
  ctx: DirectQueryFormatContext
): string {
  const { promotions, returnedCount, totalInSite } = search;
  const includeCustom =
    (intent.customAttributeFilters?.length ?? 0) > 0 || intent.kind === 'inspect';

  if (intent.kind === 'inspect' && promotions.length === 1) {
    const p = promotions[0];
    const custom = summarizeCustomAttributesForPromo(p);
    const customBlock =
      Object.keys(custom).length === 0
        ? '_No custom attributes on this record._'
        : Object.entries(custom)
            .map(([k, v]) => `| ${k} | ${v} |`)
            .join('\n');
    return [
      '## Promotion detail',
      '',
      buildSummaryTable(1, totalInSite),
      '',
      buildUnderstandingSection(intent, ctx.parseSource),
      buildFilterSection(intent),
      '### Core fields',
      '',
      `| Field | Value |`,
      `| --- | --- |`,
      `| ID | \`${p.id}\` |`,
      `| Name | ${promoName(p)} |`,
      `| Class | ${p.promotionClass || '—'} |`,
      `| Status | ${p.enabled ? 'Enabled' : 'Disabled'} |`,
      `| Archived | ${p.archived ? 'Yes' : 'No'} |`,
      '',
      '### Custom attributes',
      '',
      Object.keys(custom).length
        ? `| Attribute | Value |\n| --- | --- |\n${customBlock}`
        : '_None in SCAPI payload._',
      '',
      buildDataNotes(search, intent, ctx),
    ].join('\n');
  }

  if (intent.kind === 'count' || intent.emphasis === 'count') {
    const split = enabledSplit(promotions);
    return [
      '## Count result',
      '',
      buildSummaryTable(returnedCount, totalInSite, [
        { label: 'Enabled (in match set)', value: String(split.enabled) },
        { label: 'Disabled (in match set)', value: String(split.disabled) },
      ]),
      '',
      buildUnderstandingSection(intent, ctx.parseSource),
      buildFilterSection(intent),
      returnedCount > 0 && returnedCount <= 20
        ? [
            '### Matching promotion IDs',
            '',
            ...promotions.map((p) => `- \`${p.id}\` — ${promoName(p)}`),
            '',
          ].join('\n')
        : returnedCount > 20
          ? buildResultsTable(promotions, returnedCount, includeCustom)
          : '',
      buildDataNotes(search, intent, ctx),
    ].join('\n');
  }

  if (intent.kind === 'audit') {
    const byClass = { product: 0, order: 0, shipping: 0, other: 0 };
    const split = enabledSplit(promotions);
    for (const p of promotions) {
      const cls = String(p.promotionClass || 'other');
      if (cls in byClass) byClass[cls as keyof typeof byClass] += 1;
      else byClass.other += 1;
    }
    return [
      '## Site audit',
      '',
      buildSummaryTable(returnedCount, totalInSite, [
        { label: 'Enabled', value: String(split.enabled) },
        { label: 'Disabled', value: String(split.disabled) },
        { label: 'Product class', value: String(byClass.product) },
        { label: 'Order class', value: String(byClass.order) },
        { label: 'Shipping class', value: String(byClass.shipping) },
      ]),
      '',
      buildUnderstandingSection(intent, ctx.parseSource),
      buildFilterSection(intent),
      buildDataNotes(search, intent, ctx),
    ].join('\n');
  }

  return [
    '## Search results',
    '',
    buildSummaryTable(returnedCount, totalInSite, [
      {
        label: 'Enabled (in match set)',
        value: String(enabledSplit(promotions).enabled),
      },
    ]),
    '',
    buildUnderstandingSection(intent, ctx.parseSource),
    buildFilterSection(intent),
    buildResultsTable(promotions, returnedCount, includeCustom),
    buildDataNotes(search, intent, ctx),
  ].join('\n');
}