import { Content } from '@google/genai';
import { SfccRuntimeConfig } from './auth.js';
import {
  CustomAttributeFilter,
  PromotionListIntent,
  queryScheduleFields,
  searchAndFilterPromotions,
} from './promotionFilter.js';
import { runAgentTurn } from './agent.js';
import { filterModelOutput } from './llm/guardrails.js';
import { applyRememberedFields, rememberFieldBinding } from './llm/fieldMemory.js';
import { loadLastIntent, loadTranscript, loadTurns, recordExchange, turnsToContent } from './llm/sessionStore.js';
import { logLlmSpan, newSpanId, newTraceId } from './llm/telemetry.js';
import { formatDirectQueryReplyBrief, INSUFFICIENT_VERIFIED_DATA } from './promoChatResponse.js';
import { formatCommercialContext, loadPromotionCommercialContext } from './campaignCouponClient.js';
import { auditQueryClauses, buildFieldProfiles } from './promoFieldProfile.js';
import { PromotionRecord } from './scapiClient.js';
import {
  messageLooksLikeCustomAttributeClause,
  parseDetailFields,
  parseNaturalLanguageCustomFilters,
  parseQueryMatch,
  parseQuerySort,
  parseScheduleFilter,
  sanitizeSpokenFilters,
} from './promoIntentNaturalLanguage.js';
import { ScapiCallRecord, ScapiTraceCollector } from './scapiTrace.js';
import { parsePromotionIntentWithLlm, shouldRetryIntent } from './promoIntentLlm.js';
import { getPromotionCatalogForChat } from './promoCacheService.js';
import { queryPromotions, StructuredPromotionQuery } from './promoQueryEngine.js';
import {
  AttributeConfirmationOption,
  attributeMatchBand,
  CatalogAttributeInfo,
  attributeTextRelation,
  collectCustomAttributeCatalog,
  comparableAttributeText,
  fieldBindingConfidence,
  findAttributeValueCandidates,
  rankAttributeMatches,
  resolveCustomFiltersAgainstCatalog,
  ResolvedCustomFilter,
} from './promoAttributeCatalog.js';

export type ChatRoute = 'direct_promotion_query' | 'agent_crud';

export interface DirectQueryResult {
  route: 'direct_promotion_query';
  reply: string;
  history: Content[];
  intent: PromotionListIntent;
}

const LIST_VERBS =
  /\b(show|list|find|filter|search|display|get|which|what|how\s+many)\b.*\b(promo(tion)?s?)\b/i;
const LIST_VERBS_B =
  /\b(promo(tion)?s?)\b.*\b(with|where|having|matching|for)\b/i;
const INSPECT_VERBS = /\b(inspect|view|details?|detail|look\s*up|show)\b.*\b(promo(tion)?)\b/i;
const AUDIT_VERBS = /\b(audit|summary|overview|breakdown|report)\b.*\b(promo(tion)?s?|site)\b/i;

const CRUD_VERBS =
  /\b(create|add|new|update|modify|change|edit|delete|remove|disable|enable|clone|upsert)\b/i;
const MUTATION_VERBS =
  /\b(create|update|modify|change|edit|delete|remove|disable|enable|clone|upsert)\b/i;

const CUSTOM_ATTR_PATTERN =
  /\b(c_[a-zA-Z][a-zA-Z0-9_]*)\s*(?:=|is|equals?|contains?|:)\s*["']?([^"'\n,;]+)["']?/gi;

function inferPromotionStatus(text: string): 'all' | 'enabled' | 'disabled' {
  const withoutAttributeFlags = text.replace(
    /\b(?:with|where|having|and|plus)\s+(?:the\s+)?(?:[a-z0-9][\w]*\s+){0,8}?(?:is\s+)?(?:enabled|disabled|active|inactive|on|off|true|false)\b/gi,
    ' '
  );
  const lower = withoutAttributeFlags.toLowerCase();
  const promotionDisabled =
    /\b(?:inactive|disabled|draft)(?:\s+(?!where\b|with\b|whose\b|that\b|which\b)\w+){0,3}\s+promotions?\b/.test(lower) ||
    /\bpromotions?\s+(?:that\s+(?:are|is)\s+|which\s+are\s+|are\s+)(?:inactive|disabled|draft)\b/.test(lower);
  const promotionEnabled =
    /\b(?:active|enabled|live)(?:\s+(?!where\b|with\b|whose\b|that\b|which\b)\w+){0,3}\s+promotions?\b/.test(lower) ||
    /\bpromotions?\s+(?:that\s+(?:are|is)\s+|which\s+are\s+|are\s+)(?:active|enabled|live)\b/.test(lower);
  if (promotionDisabled) return 'disabled';
  const schedule = parseScheduleFilter(text);
  if (schedule === 'active_now' || schedule === 'upcoming') return 'enabled';
  if (promotionEnabled) return 'enabled';
  return 'all';
}

function parseStatusFilter(text: string): PromotionListIntent['statusFilter'] {
  return inferPromotionStatus(text);
}

function inferPromotionClass(text: string): PromotionListIntent['classFilter'] {
  const lower = text.toLowerCase();
  const named = lower.match(/\b(product|order|shipping)(?:\s+\w+){0,2}\s+promotions?\b/);
  const explicit = lower.match(/\b(?:class|promotion\s+class)\s+(?:is\s+)?(product|order|shipping)\b/);
  const value = explicit?.[1] || named?.[1];
  if (value === 'product' || value === 'order' || value === 'shipping') return value;
  return 'all';
}

function usableTextSearch(
  textSearch: string | undefined,
  message: string,
  hasAttributeFilters: boolean
): string | undefined {
  const query = textSearch?.trim();
  if (!query) return undefined;
  const words = query.split(/\s+/);
  if (words.length > 4) return undefined;
  if (query.length > 48) return undefined;
  if (hasAttributeFilters && words.length > 2) return undefined;
  if (message.trim().toLowerCase() === query.toLowerCase()) return undefined;
  return query;
}

export function reconcileIntentWithMessage(
  intent: PromotionListIntent,
  message: string
): PromotionListIntent {
  const spokenSchedule = parseScheduleFilter(message);
  const scheduleFilter =
    intent.scheduleFilter && intent.scheduleFilter !== 'all' ? intent.scheduleFilter : spokenSchedule ?? 'all';
  let status =
    intent.statusFilter && intent.statusFilter !== 'all'
      ? intent.statusFilter
      : inferPromotionStatus(message);
  if (status === 'all' && (scheduleFilter === 'active_now' || scheduleFilter === 'upcoming')) status = 'enabled';
  const classFilter =
    intent.classFilter && intent.classFilter !== 'all' ? intent.classFilter : inferPromotionClass(message);
  const filters = intent.customAttributeFilters;
  const spokenMatch = parseQueryMatch(message);
  const spokenSort = parseQuerySort(message);
  const qualifierQuestion = /\b(campaigns?|coupons?|customer groups?|source codes?)\b/i.test(message);
  const kind =
    intent.kind === 'count' || intent.kind === 'audit'
      ? intent.kind
      : qualifierQuestion && (!intent.kind || intent.kind === 'list')
        ? 'inspect'
        : intent.kind ?? 'list';
  return {
    ...intent,
    kind,
    statusFilter: status,
    scheduleFilter,
    classFilter,
    archivedFilter: intent.archivedFilter ?? 'all',
    textSearch: usableTextSearch(intent.textSearch, message, (filters?.length ?? 0) > 0),
    match: spokenMatch ?? intent.match ?? 'and',
    sort: spokenSort ?? intent.sort,
  };
}

function parseClassFilter(text: string): PromotionListIntent['classFilter'] {
  return inferPromotionClass(text);
}

function mergeCustomFilters(...groups: CustomAttributeFilter[][]): CustomAttributeFilter[] {
  const seen = new Set<string>();
  const out: CustomAttributeFilter[] = [];
  for (const group of groups) {
    for (const f of group) {
      const sig = `${f.attribute}|${f.operator}|${f.value ?? ''}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push(f);
    }
  }
  return out;
}

function parseCustomAttributeFilters(text: string): CustomAttributeFilter[] {
  const filters: CustomAttributeFilter[] = [];
  let match: RegExpExecArray | null;
  const re = new RegExp(CUSTOM_ATTR_PATTERN.source, 'gi');
  while ((match = re.exec(text)) !== null) {
    const attribute = match[1];
    const value = match[2]?.trim();
    if (!attribute) continue;
    const operator: CustomAttributeFilter['operator'] =
      /\bcontains?\b/i.test(text) && match[0].toLowerCase().includes('contain')
        ? 'contains'
        : 'equals';
    filters.push({ attribute, operator, value });
  }

  const existsMatch = text.match(/\b(c_[a-zA-Z][a-zA-Z0-9_]*)\s+(?:is\s+)?(?:set|defined|present)\b/i);
  if (existsMatch) {
    filters.push({ attribute: existsMatch[1], operator: 'exists' });
  }

  return mergeCustomFilters(filters, parseNaturalLanguageCustomFilters(text));
}

function extractPromotionIdForInspect(text: string): string | undefined {
  const quoted = text.match(/["']([a-zA-Z][a-zA-Z0-9_$-]{1,63})["']/);
  if (quoted) return quoted[1];

  const forId = text.match(
    /\b(?:promotion|promo)\s+(?:id\s+)?([a-zA-Z][a-zA-Z0-9_$-]{1,63})\b/i
  );
  if (forId) return forId[1];

  const inspectTail = text.match(
    /\b(?:inspect|view|details?\s+for)\s+(?:promotion\s+)?([a-zA-Z][a-zA-Z0-9_$-]{1,63})\b/i
  );
  if (inspectTail) return inspectTail[1];

  return undefined;
}

export function classifyChatRoute(message: string, hasPriorPlan = false): ChatRoute {
  const text = message.trim();
  if (!text) return 'agent_crud';

  if (/\b(campaigns?|coupons?|source codes?|customer groups?)\b/i.test(text) && !/\b(create|delete|remove)\b/i.test(text)) {
    return 'direct_promotion_query';
  }

  if (MUTATION_VERBS.test(text)) {
    return 'agent_crud';
  }

  if (CRUD_VERBS.test(text) && !LIST_VERBS.test(text) && !LIST_VERBS_B.test(text)) {
    return 'agent_crud';
  }

  const wantsAttrFilter =
    parseNaturalLanguageCustomFilters(text).length > 0 ||
    CUSTOM_ATTR_PATTERN.test(text);

  const isList =
    LIST_VERBS.test(text) ||
    LIST_VERBS_B.test(text) ||
    AUDIT_VERBS.test(text) ||
    INSPECT_VERBS.test(text) ||
    /\bc_[a-zA-Z]/.test(text) ||
    wantsAttrFilter ||
    /\bfind\b.*\bpromotions?\b/i.test(text);

  if (isList && !/\b(create|delete|remove)\b/i.test(text)) {
    return 'direct_promotion_query';
  }

  if (hasPriorPlan && !MUTATION_VERBS.test(text) && /\b(only|now|instead|same|those|ones|also|too|but|except|without|just)\b/i.test(text)) {
    return 'direct_promotion_query';
  }

  return 'agent_crud';
}

export function parsePromotionListIntentHeuristic(message: string): {
  intent: PromotionListIntent;
  confident: boolean;
} {
  const text = message.trim();
  const customAttributeFilters = parseCustomAttributeFilters(text);
  const detailFields = parseDetailFields(text);
  const promotionId = extractPromotionIdForInspect(text);

  const isAudit = AUDIT_VERBS.test(text);
  const isInspect = Boolean(promotionId) && (INSPECT_VERBS.test(text) || /^\s*inspect\b/i.test(text));

  if (isInspect && promotionId) {
    return {
      confident: true,
      intent: {
        kind: 'inspect',
        promotionId,
        customAttributeFilters: customAttributeFilters.length ? customAttributeFilters : undefined,
        detailFields: detailFields.length ? detailFields : undefined,
      },
    };
  }

  const qualifierQuestion = /\b(campaigns?|coupons?|customer groups?|source codes?)\b/i.test(text);
  const kind: PromotionListIntent['kind'] = isAudit ? 'audit' : qualifierQuestion ? 'inspect' : 'list';
  const statusFilter = parseStatusFilter(text);
  const scheduleFilter = parseScheduleFilter(text) ?? 'all';
  const classFilter = parseClassFilter(text);

  let textSearch: string | undefined;
  const nameMatch = text.match(/\b(?:named|called|name\s+(?:is|contains?))\s+["']?([^"'\n,]+)["']?/i);
  if (nameMatch) {
    textSearch = nameMatch[1].trim();
  }

  const confident =
    LIST_VERBS.test(text) ||
    LIST_VERBS_B.test(text) ||
    isAudit ||
    customAttributeFilters.length > 0 ||
    statusFilter !== 'all' ||
    scheduleFilter !== 'all' ||
    classFilter !== 'all' ||
    Boolean(textSearch);

  return {
    confident,
    intent: {
      kind,
      statusFilter,
      scheduleFilter,
      classFilter,
      textSearch,
      customAttributeFilters: customAttributeFilters.length ? customAttributeFilters : undefined,
      detailFields: detailFields.length ? detailFields : undefined,
    },
  };
}

export interface ConfirmationChoice {
  attributeKey: string;
  operator: 'equals' | 'contains';
  value?: string | number | boolean;
  decline?: boolean;
}

export interface PendingAttributeConfirmation {
  options: AttributeConfirmationOption[];
  retainedIntent?: PromotionListIntent;
  /** The words the user used for the field, kept when they confirm a match. */
  phrase?: string;
}

function toChoice(option: AttributeConfirmationOption): ConfirmationChoice {
  return {
    attributeKey: option.attributeKey,
    operator: option.operator,
    value: option.value,
  };
}

function resolveIncomingConfirmation(
  message: string,
  pending: PendingAttributeConfirmation | undefined,
  explicit?: ConfirmationChoice
): ConfirmationChoice | 'decline' | null {
  if (explicit?.decline) return 'decline';
  if (explicit?.attributeKey) return explicit;
  if (!pending?.options?.length) return null;

  const text = message.trim().toLowerCase();
  if (/^(no|nope|none|cancel)$/.test(text)) return 'decline';
  if (/^(yes|y|yeah|yep|ok|okay|confirm|confirmed|use that|use it|first)$/.test(text)) {
    return toChoice(pending.options[0]);
  }
  const numbered = text.match(/^(?:option\s*)?(\d+)$/);
  if (numbered) {
    const option = pending.options.find((item) => item.id === numbered[1]);
    return option ? toChoice(option) : null;
  }
  const byKey = pending.options.find((item) => text.includes(item.attributeKey.toLowerCase()));
  return byKey ? toChoice(byKey) : null;
}

function formatConfirmationReply(
  phrase: string,
  expected: string,
  weakKey: string | undefined,
  weakBand: string | undefined,
  weakSamples: string[] | undefined,
  options: AttributeConfirmationOption[],
  retained?: PromotionListIntent
): string {
  const lines = ['I have not filtered the catalog yet.'];
  const kept = describeRetainedFilters(retained);
  if (kept) lines.push(kept);
  if (weakKey) {
    const samples = weakSamples?.length ? weakSamples.join(', ') : 'none shown';
    lines.push(
      `\`${weakKey}\` is a ${weakBand || 'partial'} name for "${phrase}", but its values (${samples}) are not \`${expected}\`.`
    );
  } else {
    lines.push(`No exact attribute name matched "${phrase}".`);
  }
  lines.push(
    '',
    `These promotions store **${expected}**. Each line shows the promotion, the attribute id, and the value so you can check it.`,
    ''
  );
  for (const option of options) {
    const how = option.score >= 55 ? `${option.band} name match` : 'matched by this value';
    lines.push(
      `**${option.id}. \`${option.attributeKey}\`** (${how}) — ${option.promotionCount} promotion${option.promotionCount === 1 ? '' : 's'}`
    );
    for (const promo of option.promotions.slice(0, 5)) {
      lines.push(`- \`${promo.id}\` (${promo.name}) — \`${option.attributeKey}\` = \`${promo.value}\``);
    }
    if (option.promotionCount > 5) {
      lines.push(`- …and ${option.promotionCount - 5} more`);
    }
    lines.push('');
  }
  lines.push('Confirm an option below, or reply with its number. I will filter only after you confirm.');
  return lines.join('\n');
}

export async function runChatTurn(params: {
  message: string;
  sessionId: string;
  sfccConfig?: Partial<SfccRuntimeConfig>;
  cacheEnabled?: boolean;
  confirmationChoice?: ConfirmationChoice;
  pendingConfirmation?: PendingAttributeConfirmation;
  onStatus?: (stage: string) => void;
  onExplorerHits?: (payload: {
    explorerHits: PromotionRecord[];
    catalogTotal?: number;
    returnedCount?: number;
  }) => void;
}): Promise<{
  reply: string;
  sessionId: string;
  route: ChatRoute;
  intent?: PromotionListIntent;
  scapiTrace?: ScapiCallRecord[];
  attributeCatalog?: Awaited<ReturnType<typeof searchAndFilterPromotions>>['attributeCatalog'];
  parseSource?: 'heuristic' | 'llm' | 'fallback';
  explorerHits?: PromotionRecord[];
  catalogTotal?: number;
  returnedCount?: number;
  awaitingConfirmation?: boolean;
  confirmation?: PendingAttributeConfirmation;
  verified?: boolean;
  interpretation?: string;
}> {
  const started = Date.now();
  const turnMeta: { cacheSource?: string } = {};
  const prior = await loadTurns(params.sessionId);
  const history: Content[] = [
    ...turnsToContent(prior),
    { role: 'user', parts: [{ text: params.message }] },
  ];

  const finish = async (
    reply: string,
    extra: Omit<Awaited<ReturnType<typeof runChatTurn>>, 'reply' | 'sessionId'>,
    verified: boolean
  ) => {
    if (
      extra.route === 'direct_promotion_query' &&
      extra.awaitingConfirmation !== true &&
      Array.isArray(extra.explorerHits)
    ) {
      params.onExplorerHits?.({
        explorerHits: extra.explorerHits,
        catalogTotal: extra.catalogTotal,
        returnedCount: extra.returnedCount,
      });
    }
    const safe = filterModelOutput(reply);
    await recordExchange(
      params.sessionId,
      params.message,
      safe,
      extra.awaitingConfirmation ? extra.confirmation ?? null : null,
      extra.intent
    );
    logLlmSpan({
      traceId: newTraceId(),
      spanId: newSpanId(),
      model: 'chat',
      operation: 'chat.turn',
      latencyMs: Date.now() - started,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
      outcome: 'ok',
      cacheSource: turnMeta.cacheSource,
      verified,
      detail: extra.interpretation,
    });
    return { reply: safe, sessionId: params.sessionId, verified, ...extra };
  };

  const incoming = resolveIncomingConfirmation(
    params.message,
    params.pendingConfirmation,
    params.confirmationChoice
  );
  if (incoming === 'decline') {
    return finish('Okay. I will not filter on those attributes.', {
      route: 'direct_promotion_query',
      awaitingConfirmation: false,
    }, true);
  }

  if (incoming && params.pendingConfirmation?.phrase) {
    await rememberFieldBinding(params.pendingConfirmation.phrase, incoming.attributeKey);
  }

  const lastIntent = readStoredIntent(await loadLastIntent(params.sessionId));
  const route = incoming ? 'direct_promotion_query' : classifyChatRoute(params.message, Boolean(lastIntent));

  if (route === 'agent_crud') {
    params.onStatus?.('planning');
    const result = await runAgentTurn({
      history,
      sfccConfig: params.sfccConfig,
      cacheEnabled: params.cacheEnabled,
    });
    return finish(result.reply, {
      route,
      scapiTrace: result.scapiTrace,
      explorerHits: result.explorerHits,
    }, result.reply !== 'Insufficient verified data');
  }

  params.onStatus?.('retrieving');

  const trace = new ScapiTraceCollector();
  const cacheResult = await getPromotionCatalogForChat(params.sfccConfig, {
    bypassCache: params.cacheEnabled === false,
    trace,
  });
  turnMeta.cacheSource = cacheResult.source;
  const catalogAttributes = collectCustomAttributeCatalog(cacheResult.cache.promotions);
  const profiles = buildFieldProfiles(cacheResult.cache.promotions);

  let parseSource: 'heuristic' | 'llm' | 'fallback' = 'fallback';
  let intent: PromotionListIntent = parsePromotionListIntentHeuristic(params.message).intent;

  if (incoming) {
    parseSource = 'heuristic';
    const retained = params.pendingConfirmation?.retainedIntent;
    const confirmed: CustomAttributeFilter = {
      attribute: incoming.attributeKey,
      operator: incoming.operator,
      value: incoming.value,
      resolvedKey: incoming.attributeKey,
      resolvedScore: 100,
    };
    const others = (retained?.customAttributeFilters ?? []).filter(
      (filter) => filter.resolvedKey !== incoming.attributeKey && filter.attribute !== incoming.attributeKey
    );
    intent = {
      kind: retained?.kind ?? 'list',
      statusFilter: retained?.statusFilter ?? 'all',
      classFilter: retained?.classFilter ?? 'all',
      archivedFilter: retained?.archivedFilter ?? 'all',
      textSearch: retained?.textSearch,
      customAttributeFilters: [...others, confirmed],
    };
  }

  const recentTurns = (await loadTranscript(params.sessionId)).slice(-2);
  let usedReasoning = false;
  let unboundHint: string[] | undefined;

  for (let pass = 0; pass < 2 && !incoming; pass += 1) {
    const task = pass === 0 ? 'fast' as const : 'reasoning' as const;
    if ((process.env.GEMINI_API_KEY || '').trim()) {
      params.onStatus?.('planning');
      try {
        intent = await parsePromotionIntentWithLlm(params.message, profiles, task, {
          lastIntent,
          recentTurns,
          unbound: unboundHint,
        });
        parseSource = 'llm';
        usedReasoning = task === 'reasoning';
      } catch {
        intent = parsePromotionListIntentHeuristic(params.message).intent;
        parseSource = 'heuristic';
      }
    } else {
      intent = parsePromotionListIntentHeuristic(params.message).intent;
      parseSource = 'heuristic';
    }

    intent.customAttributeFilters = await applyRememberedFields(intent.customAttributeFilters);
    const extracted = parseNaturalLanguageCustomFilters(params.message);
    const current = intent.customAttributeFilters ?? [];
    const known = new Set(current.map((filter) => filter.attribute.toLowerCase()));
    const extra = extracted.filter((filter) => !known.has(filter.attribute.toLowerCase()));
    const withoutContext = (filters: CustomAttributeFilter[]) =>
      filters.filter((filter) => !/^(and|or|with|where|plus)\b/i.test(filter.attribute.trim()) && !isCommercialContextAttribute(filter.attribute));
    if (!current.length) intent.customAttributeFilters = extracted.length ? withoutContext(extracted) : undefined;
    else if (extra.length) intent.customAttributeFilters = withoutContext([...current, ...extra]);
    else intent.customAttributeFilters = withoutContext(current);
    intent.customAttributeFilters = sanitizeSpokenFilters(params.message, intent.customAttributeFilters);
    intent.detailFields = bindDetailFields(parseDetailFields(params.message), catalogAttributes);
    intent = reconcileIntentWithMessage(intent, params.message);

    const preview = groupResolvedFilters(
      resolveCustomFiltersAgainstCatalog(cacheResult.cache.promotions, intent.customAttributeFilters),
      catalogAttributes
    );
    if (!shouldRetryIntent(preview.unresolved.length, usedReasoning) || parseSource !== 'llm') break;
    unboundHint = preview.unresolved.map((filter) => filter.attribute);
  }

  const resolvedFilters = incoming
    ? (intent.customAttributeFilters ?? [])
    : resolveCustomFiltersAgainstCatalog(cacheResult.cache.promotions, intent.customAttributeFilters);
  const grouped = groupResolvedFilters(resolvedFilters, catalogAttributes);
  if (!incoming && grouped.ambiguous.length > 0) {
    const filter = grouped.ambiguous[0];
    const operator: 'equals' | 'contains' = filter.operator === 'contains' ? 'contains' : 'equals';
    let options = findAttributeValueCandidates(
      cacheResult.cache.promotions,
      filter.attribute,
      filter.value as string | number | boolean,
      operator
    );
    if (!options.length && operator === 'equals') {
      options = findAttributeValueCandidates(
        cacheResult.cache.promotions,
        filter.attribute,
        filter.value as string | number | boolean,
        'contains'
      );
    }
    if (options.length) {
      const retainedIntent: PromotionListIntent = {
        ...intent,
        customAttributeFilters: grouped.ready,
      };
      const reply = formatConfirmationReply(
        filter.attribute,
        String(filter.value),
        filter.resolvedKey,
        filter.resolvedKey ? attributeMatchBand(filter.resolvedScore) : undefined,
        filter.catalogSampleValues,
        options,
        retainedIntent
      );
      return finish(reply, {
        route: 'direct_promotion_query',
        intent,
        scapiTrace: trace.calls,
        parseSource,
        awaitingConfirmation: true,
        confirmation: { options, retainedIntent, phrase: filter.attribute },
        catalogTotal: cacheResult.cache.total,
        returnedCount: 0,
        interpretation: describeInterpretation(parseSource, intent, 'Waiting for a field confirmation.'),
      }, false);
    }
    grouped.unresolved.push(filter);
  }
  if (grouped.unresolved.length > 0) {
    return finish(
      `${INSUFFICIENT_VERIFIED_DATA}\n\n${unresolvedFieldReply(grouped.unresolved, catalogAttributes)}`,
      {
        route: 'direct_promotion_query',
        intent,
        scapiTrace: trace.calls,
        parseSource,
        catalogTotal: cacheResult.cache.total,
        returnedCount: 0,
        interpretation: describeInterpretation(parseSource, intent, 'A clause did not bind to a loaded field.'),
      },
      false
    );
  }
  intent.customAttributeFilters = dedupeBoundFilters(grouped.ready);
  const namedPromotionId = mentionedPromotionId(params.message, cacheResult.cache.promotions);
  if (namedPromotionId && !(intent.customAttributeFilters ?? []).some((filter) => (filter.resolvedKey || filter.attribute).toLowerCase() === 'id')) {
    intent.promotionId = namedPromotionId;
    intent.customAttributeFilters = [
      ...(intent.customAttributeFilters ?? []),
      { attribute: 'id', resolvedKey: 'id', operator: 'equals', value: namedPromotionId, resolvedScore: 100 },
    ];
  }
  if (intent.sort?.field) {
    const ranked = rankAttributeMatches(intent.sort.field, catalogAttributes, 1)[0];
    if (ranked && ranked.score >= 70) {
      intent.sort = { ...intent.sort, resolvedKey: ranked.key };
    }
  }
  const decision = queryPromotions(cacheResult.cache.promotions, intentToStructuredQuery(intent));
  const audited = auditQueryClauses(cacheResult.cache.promotions, intent);
  const search = {
    promotions: decision.exactRecords,
    returnedCount: decision.exactMatchCount,
    totalInSite: decision.totalInCatalog,
    appliedVia: cacheResult.source === 'cache' ? 'cache' as const : 'post_process' as const,
    scapiQueryUsed: cacheResult.source === 'refreshed',
    dataSource: cacheResult.source === 'refreshed' ? 'scapi' as const : 'cache' as const,
    scapiTrace: trace.calls,
    attributeCatalog: undefined,
    cacheVersion: cacheResult.cache.version,
  };
  const resolvedIntent: PromotionListIntent = intent;
  let reply = formatDirectQueryReplyBrief(resolvedIntent, search, {
    parseSource,
    clauseAudits: audited.audits,
    sourceIds: decision.exactRecords.map((promo) => String(promo.id ?? '')).filter(Boolean),
  });
  if (incoming) {
    reply = `Confirmed. Filtering where \`${incoming.attributeKey}\` ${incoming.operator} \`${String(incoming.value ?? '')}\`.\n\n${reply}`;
  }
  if (/\b(campaigns?|coupons?|source codes?|customer groups?)\b/i.test(params.message) || intent.kind === 'inspect') {
    const blocks: string[] = [];
    for (const promo of decision.exactRecords.slice(0, 3)) {
      const context = await loadPromotionCommercialContext(promo, params.sfccConfig, trace);
      blocks.push(`\`${String(promo.id)}\`\n${formatCommercialContext(context)}`);
    }
    if (blocks.length) {
      reply += `\n\n**Campaign and coupon details**\n\n${blocks.join('\n\n')}`;
    }
  }
  if (decision.exactMatchCount === 0 && decision.nearMatches.length > 0) {
    const hints = decision.nearMatches
      .slice(0, 5)
      .map((promo) => `\`${promo.id}\` (${promo.name || 'no name'})`)
      .join(', ');
    reply += `\n\nNo exact match. Closest promotions: ${hints}. These are not part of the result.`;
  }

  return finish(reply, {
    route: 'direct_promotion_query',
    intent: resolvedIntent,
    scapiTrace: trace.calls,
    parseSource,
    explorerHits: decision.exactRecords,
    catalogTotal: decision.totalInCatalog,
    returnedCount: decision.exactMatchCount,
    interpretation: describeInterpretation(
      parseSource,
      resolvedIntent,
      usedReasoning ? 'Retried on the reasoning model after a field did not bind.' : undefined
    ),
  }, true);
}

function readStoredIntent(value: unknown): PromotionListIntent | null {
  if (!value || typeof value !== 'object') return null;
  const kind = (value as PromotionListIntent).kind;
  if (kind !== 'list' && kind !== 'inspect' && kind !== 'audit' && kind !== 'count') return null;
  return value as PromotionListIntent;
}

function describeInterpretation(source: string, plan: PromotionListIntent, note?: string): string {
  const lines = [`Parser: ${source}`, `Kind: ${plan.kind || 'list'}`];
  if (plan.statusFilter && plan.statusFilter !== 'all') lines.push(`Status: ${plan.statusFilter}`);
  if (plan.scheduleFilter && plan.scheduleFilter !== 'all') lines.push(`Schedule: ${plan.scheduleFilter}`);
  if (plan.classFilter && plan.classFilter !== 'all') lines.push(`Class: ${plan.classFilter}`);
  if (plan.archivedFilter && plan.archivedFilter !== 'all') lines.push(`Archived: ${plan.archivedFilter}`);
  if (plan.match) lines.push(`Match: ${plan.match}`);
  if (plan.textSearch) lines.push(`Search: ${plan.textSearch}`);
  for (const filter of plan.customAttributeFilters ?? []) {
    const score = filter.resolvedScore != null ? ` (${filter.resolvedScore})` : '';
    const key = filter.resolvedKey && filter.resolvedKey !== filter.attribute
      ? `${filter.attribute} → ${filter.resolvedKey}`
      : filter.resolvedKey || filter.attribute;
    const value = filter.value === undefined ? '' : ` ${String(filter.value)}`;
    lines.push(`Field: ${key} ${filter.operator}${value}${score}`);
  }
  if (note) lines.push(note);
  return lines.join('\n');
}

function samplesLookBoolean(samples: string[] | undefined): boolean {
  if (!samples?.length) return false;
  return samples.every((sample) => /^(true|false|yes|no|0|1|on|off)$/i.test(sample.trim()));
}

function valueFitsField(filter: ResolvedCustomFilter, samples: string[] | undefined): boolean {
  if (!samples?.length || filter.value === undefined || filter.value === '') return false;
  const needle = comparableAttributeText(filter.value);
  if (!needle) return false;
  if (filter.operator === 'contains') {
    return samples.some((sample) => attributeTextRelation(filter.value, sample) !== null);
  }
  if (filter.operator === 'equals') {
    return samples.some((sample) => comparableAttributeText(sample) === needle);
  }
  if (filter.operator === 'starts_with') {
    return samples.some((sample) => comparableAttributeText(sample).startsWith(needle));
  }
  if (filter.operator === 'ends_with') {
    return samples.some((sample) => comparableAttributeText(sample).endsWith(needle));
  }
  if (filter.operator === 'before' || filter.operator === 'after' || filter.operator === 'between') {
    return samples.some((sample) => !Number.isNaN(Date.parse(sample)));
  }
  return false;
}

function groupResolvedFilters(
  filters: ResolvedCustomFilter[],
  catalog: CatalogAttributeInfo[]
): { ready: ResolvedCustomFilter[]; ambiguous: ResolvedCustomFilter[]; unresolved: ResolvedCustomFilter[] } {
  const ready: ResolvedCustomFilter[] = [];
  const ambiguous: ResolvedCustomFilter[] = [];
  const unresolved: ResolvedCustomFilter[] = [];
  for (const filter of filters) {
    const confidence = fieldBindingConfidence(filter, catalog);
    const ranked = rankAttributeMatches(filter.attribute, catalog, 4);
    const holders = ranked.filter((match) =>
      valueFitsField(filter, catalog.find((item) => item.key === match.key)?.sampleValues)
    );
    const valuePick =
      holders.length === 1 || (holders[0] && holders[0].score >= (holders[1]?.score ?? 0) + 15)
        ? holders[0]
        : undefined;
    const best = valuePick ?? ranked[0];
    const sample = catalog.find((item) => item.key === best?.key)?.sampleValues;
    const bound = best
      ? { ...filter, resolvedKey: best.key, resolvedScore: best.score, catalogSampleValues: sample }
      : filter;
    const valueConfirmsBest =
      !!best && best.score >= 85 && valueFitsField(filter, sample);
    const booleanOnText =
      (filter.operator === 'true_only' || filter.operator === 'false_only') &&
      !!sample?.length &&
      !samplesLookBoolean(sample);
    if (booleanOnText) {
      continue;
    }
    if (((confidence === 'exact' || confidence === 'related') && best) || valueConfirmsBest) {
      ready.push(bound);
      continue;
    }
    if (confidence === 'ambiguous' && filter.value !== undefined) {
      ambiguous.push(bound);
      continue;
    }
    unresolved.push(filter);
  }
  const uniqueReady = dedupeBoundFilters(ready);
  const readyKeys = new Set(uniqueReady.map((filter) => `${(filter.resolvedKey || '').toLowerCase()}|${String(filter.value ?? '').toLowerCase()}`));
  return {
    ready: uniqueReady,
    ambiguous: ambiguous.filter((filter) => !readyKeys.has(`${(filter.resolvedKey || '').toLowerCase()}|${String(filter.value ?? '').toLowerCase()}`)),
    unresolved,
  };
}

function dedupeBoundFilters(filters: ResolvedCustomFilter[]): ResolvedCustomFilter[] {
  const seen = new Set<string>();
  const unique: ResolvedCustomFilter[] = [];
  for (const filter of filters) {
    const signature = `${(filter.resolvedKey || filter.attribute).toLowerCase()}|${filter.operator}|${String(filter.value ?? '').toLowerCase()}|${String(filter.valueTo ?? '').toLowerCase()}`;
    if (seen.has(signature)) continue;
    seen.add(signature);
    unique.push(filter);
  }
  return unique;
}

function describeRetainedFilters(intent: PromotionListIntent | undefined): string {
  if (!intent) return '';
  const bits: string[] = [];
  if (intent.statusFilter === 'enabled') bits.push('enabled promotions');
  if (intent.statusFilter === 'disabled') bits.push('disabled promotions');
  if (intent.scheduleFilter && intent.scheduleFilter !== 'all') bits.push(`schedule ${intent.scheduleFilter}`);
  if (intent.classFilter && intent.classFilter !== 'all') bits.push(`${intent.classFilter} class`);
  if (intent.archivedFilter === 'archived') bits.push('archived');
  if (intent.archivedFilter === 'not_archived') bits.push('not archived');
  for (const filter of intent.customAttributeFilters ?? []) {
    bits.push(`${filter.resolvedKey || filter.attribute} ${filter.operator} ${filter.value ?? ''}`.trim());
  }
  return bits.length ? `Other filters I will still apply: ${bits.join('; ')}.` : '';
}

function bindDetailFields(phrases: string[], catalog: CatalogAttributeInfo[]): string[] | undefined {
  const keys: string[] = [];
  for (const phrase of phrases) {
    const best = rankAttributeMatches(phrase, catalog, 1)[0];
    keys.push(best && best.score >= 70 ? best.key : phrase);
  }
  const unique = [...new Set(keys)];
  return unique.length ? unique : undefined;
}

function unresolvedFieldReply(filters: ResolvedCustomFilter[], catalog: CatalogAttributeInfo[]): string {
  const lines = filters.map((filter) => {
    const ranked = rankAttributeMatches(filter.attribute, catalog, 4)
      .filter((item) => item.score >= 40)
      .map((item) => `\`${item.key}\` (${item.band}, on ${item.promotionCount})`);
    if (!ranked.length) return `I could not find a field for **${filter.attribute}** on the loaded promotions.`;
    return `For **${filter.attribute}**, closest fields on the loaded promotions: ${ranked.join(', ')}.`;
  });
  return lines.join('\n');
}

function isCommercialContextAttribute(name: string): boolean {
  const cleaned = name.replace(/^(and|or|with|where|plus|the)\s+/i, '').trim();
  return /^(campaigns?|coupons?|customer groups?|source codes?(?:\s+groups?)?|assigned promotions?)$/i.test(cleaned);
}

function mentionedPromotionId(message: string, records: PromotionRecord[]): string | undefined {
  const lower = message.toLowerCase();
  const hits = records
    .map((record) => String(record.id ?? ''))
    .filter((id) => id.length >= 3 && lower.includes(id.toLowerCase()));
  if (!hits.length) return undefined;
  const longest = Math.max(...hits.map((id) => id.length));
  const best = hits.filter((id) => id.length === longest);
  return best.length === 1 ? best[0] : undefined;
}

function intentToStructuredQuery(intent: PromotionListIntent): StructuredPromotionQuery {
  const customAttributes = (intent.customAttributeFilters ?? []).map((filter) => ({
    key: filter.attribute,
    resolvedKey: filter.resolvedKey,
    operator: filter.operator,
    value: filter.value,
    valueTo: filter.valueTo,
  }));
  return {
    query: intent.textSearch,
    match: intent.match === 'or' ? 'or' : 'and',
    sort: intent.sort?.resolvedKey || intent.sort?.field
      ? { field: intent.sort.resolvedKey || intent.sort.field, direction: intent.sort.direction }
      : undefined,
    enabled: intent.statusFilter === 'enabled' ? true : intent.statusFilter === 'disabled' ? false : undefined,
    ...queryScheduleFields(intent.scheduleFilter),
    archived: intent.archivedFilter === 'archived' ? true : intent.archivedFilter === 'not_archived' ? false : undefined,
    promotionClass: intent.classFilter && intent.classFilter !== 'all' ? intent.classFilter : undefined,
    customAttributes: customAttributes.length ? customAttributes : undefined,
  };
}