import {
  PromotionClass,
  PromotionExclusivity,
  UpsertPromotionInput,
} from '../scapiClient';

export interface ValidationOutcome {
  valid: boolean;
  missingOrInvalidFields: string[];
  errors: string[];
  notes: string[];
}

export interface ReadValidationResult {
  valid: boolean;
  promotionId: string;
  errors: string[];
}

export interface DeleteValidationResult {
  valid: boolean;
  promotionId: string;
  needsConfirmation: boolean;
  cancelled?: boolean;
  errors: string[];
}

export interface UpsertValidationResult {
  outcome: ValidationOutcome;
  needsConfirmation: boolean;
  sanitized?: UpsertPromotionInput;
}

export interface NaturalUpsertArgs {
  promotionId?: unknown;
  name?: unknown;
  promotionClass?: unknown;
  enabled?: unknown;
  explicitClass?: unknown;
  explicitEnabled?: unknown;
  userPrompt?: unknown;
  searchable?: unknown;
  archived?: unknown;
  exclusivity?: unknown;
  calloutMsg?: unknown;
  discountNote?: unknown;
  siteId?: unknown;
  isUpdateExisting?: unknown;
  userConfirmed?: unknown;
}

export type ConfirmationDecision = 'yes' | 'no' | 'none';

const ALLOWED_CLASSES: ReadonlySet<PromotionClass> = new Set<PromotionClass>([
  'product',
  'order',
  'shipping',
]);

const ALLOWED_EXCLUSIVITY: ReadonlySet<PromotionExclusivity> =
  new Set<PromotionExclusivity>(['no', 'class', 'global']);

const ID_PATTERN = /^[a-zA-Z0-9_$-]{2,64}$/;

const YES_PATTERN =
  /^(yes|y|yeah|yep|yup|confirm|confirmed|go ahead|proceed|ok|okay|sure|do it)$/i;
const NO_PATTERN =
  /^(no|n|nope|cancel|cancelled|canceled|stop|abort|don't|dont)$/i;

export function cleanId(raw: unknown): string {
  return String(raw ?? '').trim();
}

export function parseConfirmationReply(raw: unknown): ConfirmationDecision {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[.!]+$/g, '')
    .trim();

  if (!cleaned) {
    return 'none';
  }
  if (YES_PATTERN.test(cleaned)) {
    return 'yes';
  }
  if (NO_PATTERN.test(cleaned)) {
    return 'no';
  }
  return 'none';
}

export function validateReadRequest(rawId: unknown): ReadValidationResult {
  const promotionId = cleanId(rawId);

  if (!promotionId) {
    return {
      valid: false,
      promotionId: '',
      errors: ['Please provide the exact Promotion ID you want to inspect.'],
    };
  }

  if (!ID_PATTERN.test(promotionId)) {
    return {
      valid: false,
      promotionId,
      errors: [
        `"${promotionId}" is not a valid Promotion ID. Use 2–64 letters, numbers, underscores (_), hyphens (-), or dollar signs ($).`,
      ],
    };
  }

  return {
    valid: true,
    promotionId,
    errors: [],
  };
}

export function validateDeleteRequest(
  rawId: unknown,
  userConfirmed: unknown,
  userPrompt?: unknown
): DeleteValidationResult {
  const promotionId = cleanId(rawId);
  const errors: string[] = [];
  const reply = parseConfirmationReply(userPrompt);

  if (!promotionId) {
    errors.push('Please specify the exact Promotion ID you want to delete.');
  } else if (!ID_PATTERN.test(promotionId)) {
    errors.push(`"${promotionId}" is not a valid Promotion ID format.`);
  }

  if (reply === 'no' && promotionId) {
    return {
      valid: false,
      cancelled: true,
      promotionId,
      needsConfirmation: false,
      errors: [
        `Deletion of promotion "${promotionId}" was cancelled. No changes were made.`,
      ],
    };
  }

  const isConfirmed = userConfirmed === true || reply === 'yes';
  const needsConfirmation = Boolean(promotionId) && !isConfirmed;

  if (needsConfirmation) {
    errors.push(
      `Deleting promotion "${promotionId}" cannot be undone. Reply "yes" to confirm deleting "${promotionId}" or "no" to cancel.`
    );
  }

  return {
    valid: errors.length === 0,
    cancelled: false,
    promotionId,
    needsConfirmation,
    errors,
  };
}

export function validateUpsertRequest(
  args: NaturalUpsertArgs
): UpsertValidationResult {
  const errors: string[] = [];
  const missingOrInvalidFields: string[] = [];
  const notes: string[] = [];

  const promotionId = cleanId(args.promotionId);
  const name = String(args.name ?? '').trim();
  const rawClass = String(args.promotionClass ?? '').trim().toLowerCase();
  const isUpdateExisting = args.isUpdateExisting === true;
  const userConfirmed = args.userConfirmed === true;

  const reply = parseConfirmationReply(args.userPrompt);
  const promptText = String(args.userPrompt ?? '').trim().toLowerCase();
  const isPureConfirmationReply = reply === 'yes' || reply === 'no';

  if (isUpdateExisting && reply === 'no') {
    missingOrInvalidFields.push('confirmation');
    errors.push(
      `Update for promotion "${promotionId || 'this promotion'}" was cancelled. Reply "yes" if you still want to apply the changes.`
    );
    return {
      outcome: {
        valid: false,
        missingOrInvalidFields,
        errors,
        notes,
      },
      needsConfirmation: false,
    };
  }

  const hasClassKeywordInPrompt =
    !promptText ||
    isPureConfirmationReply ||
    Boolean(rawClass) ||
    /\b(product|order|shipping)\b/.test(promptText);

  const hasStatusKeywordInPrompt =
    !promptText ||
    isPureConfirmationReply ||
    typeof args.enabled === 'boolean' ||
    /\b(enable|enabled|disable|disabled|active|inactive)\b/.test(promptText);

  const classProvided =
    args.explicitClass === true &&
    ALLOWED_CLASSES.has(rawClass as PromotionClass) &&
    hasClassKeywordInPrompt;

  const enabledProvided =
    args.explicitEnabled === true &&
    typeof args.enabled === 'boolean' &&
    hasStatusKeywordInPrompt;

  if (!promotionId) {
    missingOrInvalidFields.push('promotionId');
    errors.push('Missing unique Promotion ID (for example: mens_wear_promo).');
  } else if (!ID_PATTERN.test(promotionId)) {
    missingOrInvalidFields.push('promotionId');
    errors.push(
      `Promotion ID "${promotionId}" has unsupported characters. Use 2–64 letters, numbers, underscores (_), hyphens (-), or dollar signs ($).`
    );
  }

  if (!name) {
    missingOrInvalidFields.push('name');
    errors.push(
      'Missing Display Name for the promotion (for example: Mens Wear Sale).'
    );
  } else if (name.length > 100) {
    missingOrInvalidFields.push('name');
    errors.push('Display Name must be 100 characters or fewer.');
  }

  if (!classProvided) {
    missingOrInvalidFields.push('promotionClass');
    errors.push(
      'Please specify an exact Promotion Class: "product", "order", or "shipping".'
    );
  }

  if (!enabledProvided || typeof args.enabled !== 'boolean') {
    missingOrInvalidFields.push('enabled');
    errors.push(
      'Please specify whether the status should be enabled ("enabled") or disabled ("disabled").'
    );
  }

  const effectiveConfirmed =
    userConfirmed || (isUpdateExisting && reply === 'yes');
  const needsConfirmation = isUpdateExisting && !effectiveConfirmed;

  if (needsConfirmation && promotionId) {
    errors.push(
      `Updating promotion "${promotionId}" will modify SFCC data. Reply "yes" to confirm or "no" to cancel.`
    );
  }

  let exclusivity: PromotionExclusivity | undefined;
  const rawExcl = String(args.exclusivity ?? '').trim().toLowerCase();
  if (rawExcl) {
    if (ALLOWED_EXCLUSIVITY.has(rawExcl as PromotionExclusivity)) {
      exclusivity = rawExcl as PromotionExclusivity;
    } else {
      missingOrInvalidFields.push('exclusivity');
      errors.push('Exclusivity must be "no", "class", or "global".');
    }
  }

  const searchable =
    typeof args.searchable === 'boolean' ? args.searchable : undefined;
  const archived =
    typeof args.archived === 'boolean' ? args.archived : undefined;
  const calloutMsg =
    typeof args.calloutMsg === 'string' && args.calloutMsg.trim()
      ? args.calloutMsg.trim()
      : undefined;
  const discountNote =
    typeof args.discountNote === 'string' && args.discountNote.trim()
      ? args.discountNote.trim()
      : undefined;
  const siteId =
    typeof args.siteId === 'string' && args.siteId.trim()
      ? args.siteId.trim()
      : undefined;

  if (discountNote) {
    notes.push(
      'Discount tiers and product/category qualifiers are finalized in Business Manager after the promotion shell is saved via SCAPI.'
    );
  }

  const outcome: ValidationOutcome = {
    valid: errors.length === 0,
    missingOrInvalidFields,
    errors,
    notes,
  };

  if (!outcome.valid) {
    return {
      outcome,
      needsConfirmation,
    };
  }

  return {
    outcome,
    needsConfirmation: false,
    sanitized: {
      promotionId,
      name,
      promotionClass: rawClass as PromotionClass,
      enabled: Boolean(args.enabled),
      searchable,
      archived,
      exclusivity,
      calloutMsg,
      discountNote,
      siteId,
    },
  };
}