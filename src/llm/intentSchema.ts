import { Type, type Schema } from '@google/genai';
import { z } from 'zod';

const operators = [
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'before',
  'after',
  'between',
  'exists',
  'not_exists',
  'true_only',
  'false_only',
  'false_or_unset',
  'unset_only',
] as const;

export const promotionIntentSchema = z.object({
  kind: z.enum(['list', 'inspect', 'audit', 'count']).optional(),
  promotionId: z.string().optional(),
  statusFilter: z.enum(['all', 'enabled', 'disabled']).optional(),
  scheduleFilter: z.enum(['all', 'active_now', 'upcoming', 'expired']).optional(),
  classFilter: z.enum(['all', 'product', 'order', 'shipping']).optional(),
  archivedFilter: z.enum(['all', 'archived', 'not_archived']).optional(),
  textSearch: z.string().optional(),
  emphasis: z.enum(['count', 'table']).optional(),
  match: z.enum(['and', 'or']).optional(),
  sort: z
    .object({
      field: z.string().min(1),
      direction: z.enum(['asc', 'desc']).optional(),
    })
    .optional(),
  customAttributeFilters: z
    .array(
      z.object({
        attribute: z.string().min(1),
        operator: z.string().optional(),
        value: z.union([z.string(), z.number(), z.boolean()]).optional(),
        valueTo: z.string().optional(),
        valueKind: z.enum(['boolean', 'string', 'number']).optional(),
      })
    )
    .optional(),
});

export type PromotionIntentPayload = z.infer<typeof promotionIntentSchema>;

/** Restricts attribute names to ids that exist on the loaded promotions. */
export function intentResponseSchema(fieldKeys: string[]): Schema {
  const schema = structuredClone(PROMOTION_INTENT_RESPONSE_SCHEMA);
  const filters = schema.properties?.customAttributeFilters;
  const item = filters && filters.type === Type.ARRAY ? filters.items : undefined;
  const properties = item && item.type === Type.OBJECT ? item.properties : undefined;
  if (properties && fieldKeys.length > 0 && fieldKeys.length <= 80) {
    properties.attribute = { type: Type.STRING, enum: fieldKeys };
  }
  return schema;
}

export const PROMOTION_INTENT_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  required: ['kind', 'statusFilter', 'classFilter', 'archivedFilter', 'customAttributeFilters'],
  properties: {
    kind: { type: Type.STRING, enum: ['list', 'inspect', 'audit', 'count'] },
    promotionId: { type: Type.STRING },
    statusFilter: { type: Type.STRING, enum: ['all', 'enabled', 'disabled'] },
    scheduleFilter: { type: Type.STRING, enum: ['all', 'active_now', 'upcoming', 'expired'] },
    classFilter: { type: Type.STRING, enum: ['all', 'product', 'order', 'shipping'] },
    archivedFilter: { type: Type.STRING, enum: ['all', 'archived', 'not_archived'] },
    textSearch: { type: Type.STRING },
    match: { type: Type.STRING, enum: ['and', 'or'] },
    sort: {
      type: Type.OBJECT,
      properties: {
        field: { type: Type.STRING },
        direction: { type: Type.STRING, enum: ['asc', 'desc'] },
      },
    },
    customAttributeFilters: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        required: ['attribute', 'operator'],
        properties: {
          attribute: { type: Type.STRING },
          operator: { type: Type.STRING, enum: [...operators] },
          value: { type: Type.STRING },
          valueTo: { type: Type.STRING },
          valueKind: { type: Type.STRING, enum: ['boolean', 'string', 'number'] },
        },
      },
    },
  },
};
