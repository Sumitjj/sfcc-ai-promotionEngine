import { Content } from '@google/genai';
import { SfccRuntimeConfig } from './auth';
import { PromotionListIntent, searchAndFilterPromotions } from './promotionFilter';
import { runAgentTurn } from './agent';
import { formatDirectQueryReply } from './promoChatResponse';
import {
  messageLooksLikeCustomAttributeClause,
  parseNaturalLanguageCustomFilters,
} from './promoIntentNaturalLanguage';
import { ScapiCallRecord } from './scapiTrace';
import { parsePromotionIntentWithLlm } from './promoIntentLlm';
import { getPromotionCatalogForChat } from './promoCacheService';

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

const CUSTOM_ATTR_PATTERN =
  /\b(c_[a-zA-Z][a-zA-Z0-9_]*)\s*(?:=|is|equals?|contains?|:)\s*["']?([^"'\n,;]+)["']?/gi;

function parseStatusFilter(text: string): PromotionListIntent['statusFilter'] {
  const lower = text.toLowerCase();

  if (messageLooksLikeCustomAttributeClause(text)) {
    if (/\b(?:show|list|find|get)\s+(?:all\s+)?(?:active|enabled|live)\s+promotions?\b/i.test(text)) {
      return 'enabled';
    }
    if (/\b(?:inactive|disabled)\s+promotions?\b/i.test(text)) {
      return 'disabled';
    }
    return 'all';
  }

  if (/\b(active|enabled|live)\b/.test(lower) && !/\b(inactive|disabled)\b/.test(lower)) {
    return 'enabled';
  }
  if (/\b(inactive|disabled|draft)\b/.test(lower)) {
    return 'disabled';
  }
  return 'all';
}

function parseClassFilter(text: string): PromotionListIntent['classFilter'] {
  const lower = text.toLowerCase();
  if (/\bproduct\b/.test(lower) && /\bpromo/.test(lower)) return 'product';
  if (/\border\b/.test(lower) && /\bpromo/.test(lower)) return 'order';
  if (/\bshipping\b/.test(lower) && /\bpromo/.test(lower)) return 'shipping';
  return 'all';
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

export function classifyChatRoute(message: string): ChatRoute {
  const text = message.trim();
  if (!text) return 'agent_crud';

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

  return 'agent_crud';
}

export function parsePromotionListIntentHeuristic(message: string): {
  intent: PromotionListIntent;
  confident: boolean;
} {
  const text = message.trim();
  const customAttributeFilters = parseCustomAttributeFilters(text);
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
      },
    };
  }

  const kind: PromotionListIntent['kind'] = isAudit ? 'audit' : 'list';
  const statusFilter = parseStatusFilter(text);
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
    classFilter !== 'all' ||
    Boolean(textSearch);

  return {
    confident,
    intent: {
      kind,
      statusFilter,
      classFilter,
      textSearch,
      customAttributeFilters: customAttributeFilters.length ? customAttributeFilters : undefined,
    },
  };
}

export async function runChatTurn(params: {
  message: string;
  history: Content[];
  apiKey?: string;
  model?: string;
  sfccConfig?: Partial<SfccRuntimeConfig>;
}): Promise<{
  reply: string;
  history: Content[];
  route: ChatRoute;
  intent?: PromotionListIntent;
  scapiTrace?: ScapiCallRecord[];
  attributeCatalog?: Awaited<ReturnType<typeof searchAndFilterPromotions>>['attributeCatalog'];
  parseSource?: 'heuristic' | 'llm' | 'fallback';
}> {
  const route = classifyChatRoute(params.message);

  if (route === 'agent_crud') {
    const result = await runAgentTurn({
      history: params.history,
      apiKey: params.apiKey,
      model: params.model,
      sfccConfig: params.sfccConfig,
    });
    return { ...result, route };
  }

  const apiKey = (params.apiKey || process.env.GEMINI_API_KEY || '').trim();
  const model = (params.model || process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();

  let parseSource: 'heuristic' | 'llm' | 'fallback' = 'fallback';
  let intent: PromotionListIntent;

  if (apiKey) {
    try {
      intent = await parsePromotionIntentWithLlm(params.message, apiKey, model);
      parseSource = 'llm';
    } catch {
      intent = parsePromotionListIntentHeuristic(params.message).intent;
      parseSource = 'heuristic';
    }
  } else {
    intent = parsePromotionListIntentHeuristic(params.message).intent;
    parseSource = 'heuristic';
  }

  if (intent.customAttributeFilters?.length) {
    intent.textSearch = undefined;
    intent.statusFilter = 'all';
  }

  const cacheResult = await getPromotionCatalogForChat(params.sfccConfig);

  const search = await searchAndFilterPromotions(intent, params.sfccConfig, undefined, {
    cache: cacheResult.cache,
    cacheSource: cacheResult.source,
    cacheStorage: cacheResult.storage,
  });
  const resolvedIntent: PromotionListIntent = {
    ...intent,
    statusFilter: search.resolvedCustomFilters?.length ? 'all' : intent.statusFilter,
    customAttributeFilters: search.resolvedCustomFilters ?? intent.customAttributeFilters,
  };
  const reply = formatDirectQueryReply(resolvedIntent, search, {
    parseSource,
    userMessage: params.message,
  });

  const history: Content[] = [
    ...params.history,
    { role: 'model', parts: [{ text: reply }] },
  ];

  return {
    reply,
    history,
    route: 'direct_promotion_query',
    intent: resolvedIntent,
    scapiTrace: search.scapiTrace,
    attributeCatalog: search.attributeCatalog,
    parseSource,
  };
}