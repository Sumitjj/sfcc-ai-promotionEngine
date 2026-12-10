import assert from 'node:assert/strict';
import { bindRememberedFields } from '../llm/fieldMemory.js';
import { shouldRetryIntent, normalizeLlmPromotionIntent } from '../promoIntentLlm.js';
import { parsePromotionListIntentHeuristic, classifyChatRoute } from '../promoChatRouter.js';
import { formatDirectQueryReplyBrief } from '../promoChatResponse.js';
import { FilteredPromotionSearchResult } from '../promotionFilter.js';

const checks: { name: string; run: () => void }[] = [];

function check(name: string, run: () => void): void {
  checks.push({ name, run });
}

check('a how-many question is a count', () => {
  const intent = normalizeLlmPromotionIntent({ kind: 'list' }, 'how many order promotions are enabled');
  assert.equal(intent.kind, 'count');
});

check('a confirmed phrase binds to the chosen field', () => {
  const filters = bindRememberedFields(
    [{ attribute: 'offer type', operator: 'equals', value: 'App' }],
    new Map([['offer type', 'c_offerType']])
  );
  assert.equal(filters?.[0]?.attribute, 'c_offerType');
  assert.equal(filters?.[0]?.resolvedKey, 'c_offerType');
  assert.equal(filters?.[0]?.resolvedScore, 100);
});

check('enabled order promotions keep status and class', () => {
  const { intent } = parsePromotionListIntentHeuristic('enabled order promotions');
  assert.equal(intent.statusFilter, 'enabled');
  assert.equal(intent.classFilter, 'order');
});

check('the reply shows the matching id and field value', () => {
  const search: FilteredPromotionSearchResult = {
    totalInSite: 80,
    returnedCount: 1,
    promotions: [{ id: 'promo-app', enabled: true, c_offerType: 'App' }],
    appliedVia: 'cache',
    scapiQueryUsed: false,
  };
  const reply = formatDirectQueryReplyBrief(
    {
      kind: 'list',
      customAttributeFilters: [
        { attribute: 'c_offerType', operator: 'equals', value: 'App', resolvedKey: 'c_offerType' },
      ],
    },
    search,
    { parseSource: 'llm' }
  );
  assert.match(reply, /promo-app/);
  assert.match(reply, /c_offerType=App/);
  assert.match(reply, /\*\*1\*\* enabled/);
});

check('a short follow-up stays on the catalog plan', () => {
  assert.equal(classifyChatRoute('now only the shipping ones', true), 'direct_promotion_query');
  assert.equal(classifyChatRoute('now only the shipping ones'), 'agent_crud');
  assert.equal(classifyChatRoute('delete the shipping ones', true), 'agent_crud');
});
check('an unbound clause retries once', () => {
  assert.equal(shouldRetryIntent(1, false), true);
  assert.equal(shouldRetryIntent(1, true), false);
  assert.equal(shouldRetryIntent(0, false), false);
});

let failed = 0;
for (const item of checks) {
  try {
    item.run();
    console.log(`ok  ${item.name}`);
  } catch (err) {
    failed += 1;
    console.error(`fail  ${item.name}`);
    console.error(err);
  }
}

if (failed) {
  console.error(`${failed} of ${checks.length} intent checks failed`);
  process.exit(1);
}
console.log(`${checks.length} intent checks passed`);
