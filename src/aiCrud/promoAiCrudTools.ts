import { FunctionDeclaration, Type } from '@google/genai';
import { SfccRuntimeConfig } from '../auth';
import {
  deletePromotion,
  getPromotionById,
  upsertPromotion,
} from '../scapiClient';
import {
  NaturalUpsertArgs,
  validateDeleteRequest,
  validateReadRequest,
  validateUpsertRequest,
} from './promoCrudValidator';
import {
  CustomAttributeFilter,
  PromotionCatalogContext,
  searchAndFilterPromotions,
  summarizeCustomAttributesForPromo,
} from '../promotionFilter';
import {
  findPromotionInCache,
  patchPromotionInCache,
  removePromotionFromCache,
} from '../promoCacheService';

export const AI_CRUD_TOOLS: FunctionDeclaration[] = [
  {
    name: 'ai_read_promotions',
    description:
      'List promotions with optional status/class filters, or inspect a single promotion by promotionId.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        promotionId: {
          type: Type.STRING,
          description: 'Optional exact promotion ID to fetch full details for one promotion',
        },
        statusFilter: {
          type: Type.STRING,
          enum: ['all', 'enabled', 'disabled'],
          description: 'Filter list by enabled status',
        },
        classFilter: {
          type: Type.STRING,
          enum: ['all', 'product', 'order', 'shipping'],
          description: 'Filter list by promotion class',
        },
        textSearch: {
          type: Type.STRING,
          description: 'Optional free-text match on ID, name, or c_* attribute values',
        },
        customAttributeFilters: {
          type: Type.ARRAY,
          description:
            'Optional filters on promotion custom attributes (c_*). Applied server-side after SCAPI fetch.',
          items: {
            type: Type.OBJECT,
            properties: {
              attribute: { type: Type.STRING, description: 'Custom attribute id, e.g. c_campaignType' },
              operator: {
                type: Type.STRING,
                enum: ['equals', 'contains', 'exists', 'not_equals'],
              },
              value: { type: Type.STRING, description: 'Value when operator is equals, contains, or not_equals' },
            },
            required: ['attribute', 'operator'],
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
  catalogContext?: PromotionCatalogContext
): Promise<unknown> {
  if (name === 'ai_read_promotions') {
    const hasId = typeof args.promotionId === 'string' && args.promotionId.trim().length > 0;
    if (hasId) {
      const check = validateReadRequest(args.promotionId);
      if (!check.valid) {
        return {
          status: 'validation_failed',
          errors: check.errors,
        };
      }
      const cached =
        catalogContext?.cache &&
        findPromotionInCache(catalogContext.cache, check.promotionId);
      const promo = cached ?? (await getPromotionById(check.promotionId, sfccConfig));
      return {
        status: 'ok',
        promotion: promo,
        dataSource: cached ? 'cache' : 'scapi',
      };
    }

    const customFilters = Array.isArray(args.customAttributeFilters)
      ? (args.customAttributeFilters as CustomAttributeFilter[])
      : undefined;

    const search = await searchAndFilterPromotions(
      {
        kind: 'list',
        statusFilter: (String(args.statusFilter || 'all') as 'all' | 'enabled' | 'disabled'),
        classFilter: (String(args.classFilter || 'all') as
          | 'all'
          | 'product'
          | 'order'
          | 'shipping'),
        textSearch: typeof args.textSearch === 'string' ? args.textSearch : undefined,
        customAttributeFilters: customFilters,
      },
      sfccConfig,
      undefined,
      catalogContext
    );

    return {
      status: 'ok',
      totalInSite: search.totalInSite,
      returnedCount: search.returnedCount,
      appliedVia: search.appliedVia,
      dataSource: search.dataSource,
      promotions: search.promotions.map((p) => ({
        id: p.id,
        name:
          typeof p.name === 'string'
            ? p.name
            : p.name?.default || '(no display name)',
        class: p.promotionClass || 'unknown',
        enabled: Boolean(p.enabled),
        searchable: typeof p.searchable === 'boolean' ? p.searchable : undefined,
        archived: Boolean(p.archived),
        customAttributes: summarizeCustomAttributesForPromo(p),
      })),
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

    const saved = await upsertPromotion(sanitized, mergedConfig);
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

    const deleted = await deletePromotion(check.promotionId, sfccConfig);
    await removePromotionFromCache(sfccConfig, deleted.id);
    return { status: 'ok', ...deleted };
  }

  return { status: 'error', error: `Unsupported AI CRUD tool: ${name}` };
}