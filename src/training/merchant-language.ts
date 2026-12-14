/** Spoken words and phrase lists the question parser uses. Edit this file to teach a new phrase. */

export const SYSTEM_FIELD_IDS = [
  'id',
  'name',
  'enabled',
  'archived',
  'promotionClass',
  'exclusivity',
  'rank',
  'startDate',
  'endDate',
  'calloutMsg',
  'creationDate',
  'lastModified',
  'tags',
  'campaignId',
] as const;

export const ATTRIBUTE_PHRASE_NOISE = new Set([
  'a',
  'an',
  'the',
  'attribute',
  'attributes',
  'value',
  'values',
  'field',
  'fields',
  'property',
  'properties',
  'custom',
  'system',
  'configured',
  'configuration',
  'set',
  'flag',
  'of',
  'for',
]);

export const QUESTION_WORDS = new Set([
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

export const FOLLOW_UP_WORDS = [
  'only',
  'now',
  'instead',
  'same',
  'those',
  'ones',
  'also',
  'too',
  'but',
  'except',
  'without',
  'just',
];

export const FOLLOW_UP_MENTION = new RegExp(`\\b(${FOLLOW_UP_WORDS.join('|')})\\b`, 'i');

/** A question is asking about campaign, coupon, customer group, or source code details. */
export const QUALIFIER_MENTION = /\b(campaigns?|coupons?|customer groups?|source codes?)\b/i;

const QUALIFIER_NAME =
  /^(campaigns?|coupons?|customer groups?|source codes?(?:\s+groups?)?|assigned promotions?)$/i;

export function isQualifierLabel(name: string): boolean {
  const cleaned = name.replace(/^(and|or|with|where|plus|the)\s+/i, '').trim();
  return QUALIFIER_NAME.test(cleaned);
}

export const EXPIRED_SCHEDULE = /\b(expired|already ended|past (?:their |the )?end)\b/;
export const UPCOMING_SCHEDULE = /\b(upcoming|not yet started|starts in the future)\b/;
export const SCHEDULED_WORD = /\bscheduled\b/;
export const ACTIVE_NOW_SCHEDULE = /\b(running|currently active|active now|in effect)\b/;
export const LIVE_WORD = /\blive\b/;
export const PROMOTION_WORD = /\bpromotions?\b/;

export const EXCLUSIVITY_PHRASES: Array<[RegExp, string]> = [
  [/\b(?:globally exclusive|global exclusive|exclusivity(?:\s+is|\s+of)?\s+global)\b/i, 'global'],
  [/\b(?:class exclusive|exclusive to class|exclusivity(?:\s+is|\s+of)?\s+class)\b/i, 'class'],
  [/\b(?:no exclusivity|not exclusive|non-exclusive|exclusivity(?:\s+is|\s+of)?\s+(?:no|none))\b/i, 'no'],
];

/** "not having … as …" sits immediately before the field clause. */
export const NEGATION_BEFORE_CLAUSE = /\b(?:not|n't|without)\s+$/i;
