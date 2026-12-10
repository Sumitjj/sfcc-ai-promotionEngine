import { FunctionDeclaration, Type } from '@google/genai';
import { SfccRuntimeConfig } from '../auth.js';
import { ScapiTraceCollector } from '../scapiTrace.js';
import { toScapiPromotionDocument } from '../scapiPromotionDocument.js';
import {
  deletePromotion,
  getPromotionById,
  upsertPromotion,
} from '../scapiClient.js';
import {
  NaturalUpsertArgs,
  validateDeleteRequest,
  validateReadRequest,
  validateUpsertRequest,
} from './promoCrudValidator.js';
import {
  PromotionCatalogContext,
} from '../promotionFilter.js';
import {
  CustomAttributeCriterion,
  describeQueryDecision,
  normalizePromotion,
  queryPromotions,
  StructuredPromotionQuery,
} from '../promoQueryEngine.js';
import {
  findPromotionInCache,
  patchPromotionInCache,
  removePromotionFromCache,
} from '../promoCacheService.js';

export const AI_CRUD_TOOLS: FunctionDeclaration[] = [
  {
    name: 'search_sfcc_promotions',
    description:
      'Search the SFCC promotion catalog with structured filters. The server matches promotions deterministically and returns normalized summaries, counts, and near-matches. Map user hints such as VIP, free shipping, or a custom flag into query, enabled, promotionClass, activeOnDate, or customAttributes. Do not invent c_* keys; if unsure, call this tool with a query and then use discoveredCustomAttributeKeys from the response.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        promotionId: {
          type: Type.STRING,
          description: 'Optional exact promotion ID when the user wants one promotion inspected',
        },
        query: {
          type: Type.STRING,
          description: 'Optional keyword, promotion ID fragment, or name hint',
        },
        enabled: {
          type: Type.BOOLEAN,
          description: 'Optional active (true) or inactive (false) status',
        },
        promotionClass: {
          type: Type.STRING,
          enum: ['PRODUCT', 'ORDER', 'SHIPPING', 'product', 'order', 'shipping'],
          description: 'Optional promotion class',
        },
        activeOnDate: {
          type: Type.STRING,
          description: 'Optional ISO date. Keeps promotions whose startDate/endDate include this day. Missing dates stay eligible.',
        },
        customAttributes: {
          type: Type.ARRAY,
          description:
            'Optional custom attribute filters. Use key names from the catalog (usually c_*). Operators: equals, contains, exists.',
          items: {
            type: Type.OBJECT,
            properties: {
              key: { type: Type.STRING, description: 'Attribute key, for example c_customerSegment' },
              operator: { type: Type.STRING, enum: ['equals', 'contains', 'exists'] },
              value: { type: Type.STRING, description: 'Comparison value for equals or contains' },
            },
            required: ['key', 'operator'],
          },
        },
      },
    },
  },
  {
    name: 'ai_create_or_update_promotion',
    description:
      'Create a new promotion or update an existing promotion in SFCC after validating all fields. ' +
      'For updates to an existing promotion, set isUpdateExisting=true and only set userConfirmed=true after the user confirms.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        promotionId: { type: Type.STRING, description: 'Unique promotion ID' },
        name: { type: Type.STRING, description: 'Display name of the promotion' },
        promotionClass: {
          type: Type.STRING,
          enum: ['product', 'order', 'shipping'],
          description: 'Promotion class: product, order, or shipping',
        },
        enabled: { type: Type.BOOLEAN, description: 'Whether enabled (true or false)' },
        searchable: { type: Type.BOOLEAN, description: 'Optional searchable flag' },
        archived: { type: Type.BOOLEAN, description: 'Optional archived flag' },
        exclusivity: {
          type: Type.STRING,
          enum: ['no', 'class', 'global'],
          description: 'Optional exclusivity mode',
        },
        calloutMsg: { type: Type.STRING, description: 'Optional callout message' },
        discountNote: {
          type: Type.STRING,
          description: 'Optional discount description for Business Manager handoff',
        },
        siteId: { type: Type.STRING, description: 'Optional SFCC site ID' },
        isUpdateExisting: {
          type: Type.BOOLEAN,
          description: 'Set to true when modifying an existing promotion',
        },
        userConfirmed: {
          type: Type.BOOLEAN,
          description: 'Set to true only after explicit user confirmation for an update',
        },
      },
      required: ['promotionId', 'name', 'promotionClass', 'enabled'],
    },
  },
  {
    name: 'ai_delete_promotion',
    description:
      'Delete a promotion by promotionId ONLY after explicit user confirmation (userConfirmed=true).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        promotionId: { type: Type.STRING, description: 'Exact promotion ID to delete' },
        userConfirmed: {
          type: Type.BOOLEAN,
          description: 'Must be true only after the user explicitly confirms deletion',
        },
      },
      required: ['promotionId', 'userConfirmed'],
    },
  },
];

export async function runValidatedAiCrudTool(
  name: string,
  args: Record<string, unknown>,
  sfccConfig?: Partial<SfccRuntimeConfig>,
  catalogContext?: PromotionCatalogContext,
  trace?: ScapiTraceCollector,
  options?: { allowCacheRead?: boolean }
): Promise<unknown> {
  if (name === 'search_sfcc_promotions' || name === 'ai_read_promotions') {
    const hasId = typeof args.promotionId === 'string' && args.promotionId.trim().length > 0;
    if (hasId) {
      const check = validateReadRequest(args.promotionId);
      if (!check.valid) {
        return {
          status: 'validation_failed',
          errors: check.errors,
        };
      }
      const allowCacheRead = options?.allowCacheRead !== false;
      const cached =
        allowCacheRead && catalogContext?.cache
          ? findPromotionInCache(catalogContext.cache, check.promotionId)
          : undefined;
      if (cached && trace) {
        trace.add({
          label: `getPromotion ${check.promotionId} (cache)`,
          method: 'CACHE',
          url: 'promo-cache://catalog',
          status: 200,
          ok: true,
          durationMs: 0,
          responseBody: toScapiPromotionDocument(cached),
        });
      }
      const promo = toScapiPromotionDocument(
        cached ?? (await getPromotionById(check.promotionId, sfccConfig, { trace }))
      );
      const normalized = normalizePromotion(promo);
      return {
        status: 'ok',
        dataSource: cached ? 'cache' : 'scapi',
        exactMatchCount: 1,
        exactMatches: [normalized],
        nearMatches: [],
        explorerPromotionIds: [normalized.id],
        guidance: `Cite promotion ${normalized.id} only from this payload.`,
      };
    }

    const records = catalogContext?.cache?.promotions ?? [];
    const decision = queryPromotions(records, structuredQueryFromArgs(args));
    return {
      status: 'ok',
      dataSource: catalogContext?.cacheSource === 'refreshed' ? 'scapi' : 'cache',
      totalInCatalog: decision.totalInCatalog,
      exactMatchCount: decision.exactMatchCount,
      truncated: decision.truncated,
      exactMatches: decision.exactMatches,
      nearMatches: decision.nearMatches,
      discoveredCustomAttributeKeys: decision.discoveredCustomAttributeKeys,
      matchedAttributeKeys: decision.matchedAttributeKeys,
      explorerPromotionIds: decision.exactRecords.map((promo) => String(promo.id)),
      guidance: describeQueryDecision(decision),
    };
  }

  if (name === 'ai_create_or_update_promotion') {
    const { outcome, needsConfirmation, sanitized } = validateUpsertRequest(
      args as NaturalUpsertArgs
    );

    if (!outcome.valid || !sanitized) {
      return {
        status: needsConfirmation ? 'confirmation_required' : 'validation_failed',
        missingOrInvalidFields: outcome.missingOrInvalidFields,
        errors: outcome.errors,
        notes: outcome.notes,
      };
    }

    const mergedConfig: Partial<SfccRuntimeConfig> = {
      ...sfccConfig,
      ...(sanitized.siteId ? { siteId: sanitized.siteId } : {}),
    };

    const saved = await upsertPromotion(sanitized, mergedConfig, { trace });
    await patchPromotionInCache(mergedConfig, saved);
    return {
      status: 'ok',
      action: args.isUpdateExisting ? 'updated' : 'created',
      promotion: saved,
      notes: outcome.notes,
    };
  }

  if (name === 'ai_delete_promotion') {
    const check = validateDeleteRequest(args.promotionId, args.userConfirmed);
    if (!check.valid) {
      return {
        status: check.needsConfirmation ? 'confirmation_required' : 'validation_failed',
        promotionId: check.promotionId,
        errors: check.errors,
      };
    }

    const deleted = await deletePromotion(check.promotionId, sfccConfig, { trace });
    await removePromotionFromCache(sfccConfig, deleted.id);
    return { status: 'ok', ...deleted };
  }

  return { status: 'error', error: `Unsupported AI CRUD tool: ${name}` };
}

function structuredQueryFromArgs(args: Record<string, unknown>): StructuredPromotionQuery {
  const customAttributes: CustomAttributeCriterion[] = [];
  if (Array.isArray(args.customAttributes)) {
    for (const item of args.customAttributes) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const key = String(row.key ?? row.attribute ?? '').trim();
      const operator = String(row.operator ?? 'equals');
      if (!key) continue;
      if (operator !== 'equals' && operator !== 'contains' && operator !== 'exists') continue;
      customAttributes.push({
        key,
        operator,
        value: row.value as CustomAttributeCriterion['value'],
      });
    }
  }

  const classRaw = String(args.promotionClass ?? args.classFilter ?? '').trim().toLowerCase();
  const promotionClass =
    classRaw === 'product' || classRaw === 'order' || classRaw === 'shipping' ? classRaw : undefined;
  const enabled =
    typeof args.enabled === 'boolean'
      ? args.enabled
      : args.statusFilter === 'enabled'
        ? true
        : args.statusFilter === 'disabled'
          ? false
          : undefined;

  return {
    query: String(args.query ?? args.textSearch ?? '').trim() || undefined,
    enabled,
    promotionClass,
    customAttributes: customAttributes.length ? customAttributes : undefined,
    activeOnDate: typeof args.activeOnDate === 'string' ? args.activeOnDate : undefined,
  };
}