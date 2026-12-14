import assert from 'node:assert/strict';
import { bindRememberedFields } from '../llm/fieldMemory.js';
import { shouldRetryIntent, normalizeLlmPromotionIntent } from '../promoIntentLlm.js';
import { parsePromotionListIntentHeuristic, classifyChatRoute, reconcileIntentWithMessage } from '../promoChatRouter.js';
import { formatDirectQueryReplyBrief } from '../promoChatResponse.js';
import { FilteredPromotionSearchResult, queryScheduleFields } from '../promotionFilter.js';
import { queryPromotions } from '../promoQueryEngine.js';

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
check('having a field value shows another field without naming a special attribute', () => {
  const samples = [
    {
      message:
        'I want to see the promotions that are having the value of offer type and also i want to know what is the exclusivity of those promotions. Filter the promotions accordingly',
      filter: /offer type/i,
      detail: 'exclusivity',
    },
    {
      message: 'Show promotions configured with region and tell me what is the currency of those promotions',
      filter: /region/i,
      detail: 'currency',
    },
  ];
  for (const sample of samples) {
    const { intent } = parsePromotionListIntentHeuristic(sample.message);
    const filters = intent.customAttributeFilters ?? [];
    assert.equal(filters.length, 1, sample.message);
    assert.equal(filters[0]?.operator, 'exists');
    assert.match(filters[0]?.attribute ?? '', sample.filter);
    assert.deepEqual(intent.detailFields, [sample.detail]);
    assert.equal(
      filters.some((filter) => filter.attribute.toLowerCase() === sample.detail && filter.operator === 'equals'),
      false
    );
  }
});

check('running is enabled on the current schedule and enabled is only the flag', () => {
  const running = parsePromotionListIntentHeuristic('running promotions').intent;
  assert.equal(running.statusFilter, 'enabled');
  assert.equal(running.scheduleFilter, 'active_now');
  const live = parsePromotionListIntentHeuristic('currently active promotions').intent;
  assert.equal(live.statusFilter, 'enabled');
  assert.equal(live.scheduleFilter, 'active_now');
  const enabled = parsePromotionListIntentHeuristic('enabled promotions').intent;
  assert.equal(enabled.statusFilter, 'enabled');
  assert.equal(enabled.scheduleFilter, 'all');
  const restored = reconcileIntentWithMessage(
    { kind: 'list', statusFilter: 'all', scheduleFilter: 'all' },
    'running promotions'
  );
  assert.equal(restored.statusFilter, 'enabled');
  assert.equal(restored.scheduleFilter, 'active_now');
});

check('upcoming product promotions keep the class and a future start', () => {
  const intent = parsePromotionListIntentHeuristic('upcoming product promotions').intent;
  assert.equal(intent.statusFilter, 'enabled');
  assert.equal(intent.classFilter, 'product');
  assert.equal(intent.scheduleFilter, 'upcoming');
});

check('class exclusive and global exclusive are exclusivity values', () => {
  const byClass = parsePromotionListIntentHeuristic('class exclusive product promotions').intent;
  assert.equal(byClass.classFilter, 'product');
  assert.equal(byClass.customAttributeFilters?.length, 1);
  assert.equal(byClass.customAttributeFilters?.[0]?.attribute, 'exclusivity');
  assert.equal(byClass.customAttributeFilters?.[0]?.operator, 'equals');
  assert.equal(byClass.customAttributeFilters?.[0]?.value, 'class');
  const globalExclusive = parsePromotionListIntentHeuristic('globally exclusive promotions').intent;
  assert.equal(globalExclusive.classFilter, 'all');
  assert.equal(globalExclusive.customAttributeFilters?.[0]?.attribute, 'exclusivity');
  assert.equal(globalExclusive.customAttributeFilters?.[0]?.value, 'global');
});

check('running, upcoming, and expired use the promotion dates', () => {
  const now = new Date('2026-06-15T12:00:00.000Z');
  const promotions = [
    { id: 'open', enabled: true },
    { id: 'current', enabled: true, startDate: '2026-06-01T00:00:00.000Z', endDate: '2026-06-30T00:00:00.000Z' },
    { id: 'future', enabled: true, startDate: '2026-07-01T00:00:00.000Z' },
    { id: 'past', enabled: true, endDate: '2026-05-01T00:00:00.000Z' },
    { id: 'off', enabled: false, startDate: '2026-06-01T00:00:00.000Z', endDate: '2026-06-30T00:00:00.000Z' },
  ];
  const ids = (schedule: 'active_now' | 'upcoming' | 'expired', enabled?: boolean) =>
    queryPromotions(promotions, { enabled, ...queryScheduleFields(schedule, now) })
      .exactRecords.map((row) => row.id)
      .sort();
  assert.deepEqual(ids('active_now', true), ['current', 'open']);
  assert.deepEqual(ids('upcoming', true), ['future']);
  assert.deepEqual(ids('expired'), ['past']);
});

check('not having a field as a multi-word value stays a full not-equals filter', () => {
  const { intent } = parsePromotionListIntentHeuristic(
    'how many promotion are not having the offer type as fill the bag'
  );
  assert.equal(intent.kind, 'count');
  const filters = intent.customAttributeFilters ?? [];
  assert.equal(filters.length, 1);
  assert.match(filters[0]?.attribute ?? '', /offer type/i);
  assert.equal(filters[0]?.operator, 'not_equals');
  assert.equal(filters[0]?.value, 'fill the bag');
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
