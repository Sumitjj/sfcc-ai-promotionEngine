# AI accuracy gap analysis

Assessment date: 15 December 2026. This document explains why a correctly configured chat can still return the wrong promotion list, an empty list, or a clarification. It does not change the application.

The executor does not invent promotion ids. `PromotionIntelligence._execute` in `backend/app/ai/advanced.py` counts only rows for which the validated predicate and schedule both return true. The failure mode is earlier: the plan does not mean what the merchant asked, the Salesforce payload does not contain the field the plan expects, or enrichment stops before that field is loaded.

## What was observed on the configured site

A read-only sample through the existing `Promotions.search` and `Assignments.get` adapters, without retaining record bodies, showed:

- `promotionsSearch` reported 83 promotions.
- An `enabled = true` search page contained 46 hits.
- Those enabled hits did not include `startDate` or `endDate`.
- Other hits carried calendar dates of about nine characters and no timezone.
- For promotions that had a campaign id, `getCampaignPromotionAssignment` sometimes returned an empty `schedule` object. One assignment call returned HTTP 500.

So "active" cannot be computed from the search hit alone. The dates, when they exist, are often on the assignment, and they are not always timezone-aware timestamps.

## Why "active promotion list" returned 0

`parse_merchant_query` did not originally match "active promotion list". The question went to Gemini. A successful model response set `schedule` to `active_now` and `enabled` to true. `evaluate_search` then called `getPromotion` and `getCampaignPromotionAssignment`. The chat request completed HTTP 200 in about 7.2 seconds with zero hits.

`matches` in `PromotionIntelligence._execute` passed the sentinel `False` when `startDate` or `endDate` was absent. `schedule_match` treated a non-string as unknown. `evaluate_search` counts only a decision of `True`, so unknown rows were dropped. Date-only strings were also unknown, because `schedule_match` required `tzinfo`.

`schedule_match` in `backend/app/ai/merchant_language.py` now follows the rule in `backend/app/ai/prompts/intent.md` and in commit `d827f67` `src/promotionFilter.ts`: a missing start has already begun, a missing end does not expire, and a calendar date is read as UTC. That removes the false zero for open-ended enabled promotions. It does not make the promotion "active" in the Script API sense.

`dw.campaign.Promotion.active` also depends on the parent campaign being active. The current matcher does not read campaign `enabled` or the campaign window. If the assignment read fails, the promotion can still be listed. The reply does not say that the campaign state was unknown.

## Intent is only partly recognized

`deterministic_intent` in `backend/app/services/chat.py` full-matches a small grammar. These are handled without a model:

- "list enabled order promotions"
- "how many order promotions are enabled"
- "show promotion PROMO_ID"
- "now only the shipping ones", when a previous list exists

`parse_merchant_query` adds another full-match layer for schedule and exclusivity phrases, including "active promotion list", "list of upcoming order promotions", and "already ended promotions". The golden file `backend/tests/fixtures/intent_golden.json` covers six of those shapes.

These are not full-matched, so they depend on Gemini and on the 8-node schema:

- "What offers are enabled right now?"
- "Find ongoing promotions."
- "Which promotions are using promoType = DM?" unless that exact `c_` id is already in the registry and the model copies it
- "Show campaigns having more than five promotions."
- "Which promotions can run together?"
- "Show promotions where the campaign is active but the promotion itself is disabled."

There is no query rewriter and no synonym table outside the two regular expressions and the prompt text. `IntentType` has 11 values. The requested set of 23 intents is not implemented. In particular there is no intent for source-code lookup, customer-group lookup, combinability, or a concept explanation that is routed to the knowledge index.

A plan Gemini cannot express, or that names an unknown field, becomes the clarification "Please specify the promotion or an unambiguous registered field and value." A provider error becomes "Model planning is unavailable." Both look like a failed product answer even when Salesforce is healthy.

## Entity extraction does not resolve names

`EntityExtraction` on the internal plan can hold one promotion id, a campaign id, a coupon id, and up to a small list of promotion ids. `GeminiEntities` in the provider schema keeps only `promotion_id` and `promotion_ids`. `_bound_ids` in `backend/app/ai/advanced.py` rejects an id that does not appear in the user text or the previous plan. That blocks invented ids. It also means a campaign name, a coupon code, or a partial promotion name is not looked up. There is no alias index.

Comparison is limited to ids the user typed. "Compare the summer offer and the loyalty offer" cannot be resolved.

## Custom attributes are not instance metadata

`FIELD_METADATA` in `backend/app/ai/planner.py` lists system fields only. Additional fields come from `Settings.custom_promotion_fields`, which is empty by default. `getAttributeDefinitions` can read `/system/object-types/{objectType}/attribute-definitions`, and `Attributes` in `adapters.py` wraps it. Chat never calls that method.

Consequences:

- A new `c_*` attribute does not become searchable until someone edits configuration and restarts.
- Display names are not mapped. The Node prompt told the model to map a spoken name onto ids observed on the promotions just loaded. Python asks the model to pick exactly one supplied field id. If the registry is empty, every custom-attribute question is a clarification.
- The model is instructed not to invent a `c_` name. That is the correct safety rule, and it is also why the assistant looks ignorant of the site's attributes.
- `starts_with` and `ends_with` existed in the Node intent schema. They are not operators in `planner.py`. The prompt tells the model to clarify instead of approximating them.

## Relationships are flattened or skipped

`_related` in `backend/app/ai/advanced.py` runs only while a promotion search still needs dates, a discount, or qualifier fields. When it finds a campaign id on `assignmentInformation`, it calls `Assignments.get` and copies `coupons`, `customerGroups`, `sourceCodeGroups`, `rank`, and schedule dates onto the promotion document with `setdefault`. The copy does not record whether the value came from the assignment or would also exist on the campaign.

`Campaign` itself has `coupons`, `customerGroups`, and `sourceCodeGroups`. Chat campaign search does not join those lists to promotions. A question such as "which promotions inherit customer groups from campaign X" has no service that compares the two payloads.

These operations exist and are unused by `PromotionIntelligence`:

- `assignmentsSearch`
- `getCampaignPromotionAssignments`
- `getPromotionCompatibility`
- `getCouponCodes`

`Compatibility` in `wire.py` has `combinablePromotions` and `mutuallyExclusivePromotions`. Nothing in the chat path reads them, so "which promotions can run together?" cannot be grounded. Rank is a field on the assignment enrichment path and can be filtered only when the plan names `rank` and the assignment read succeeds. Rank is not exclusivity, and the prompt says so, but there is no combinability service.

## Rules and the reply understate what Salesforce returned

`Rules.get` returns `promotionRule` as JSON, including qualifying and discounted product blocks when Salesforce sends them. The planner's discount fields are only `discountType`, `discountPercentage`, and `discountAmount`, and only for types `percentage` and `amount`. `_discount` formats a single percentage or amount. Bonus, tier, fixed price, Buy X/Get Y, and shipping-method conditions stay inside the JSON and are not explained.

The user-visible search reply is a count plus up to twelve rows of requested evidence fields. It does not cite the SCAPI operation, the site, or the time of the read. `verified` is false when any considered row was unknown or the page scan was incomplete. The sentence added in that case is "The result is partial." It does not say which field was missing.

## Context the model does and does not see

On a planning call the model receives the question, the previous plan for an explicit follow-up, up to six lexical examples, and the operator list for every intent. It does not receive promotion rows. That is intentional: rows are loaded after the plan is validated.

The failure is not "too many promotion records in the prompt." The failure is that the plan is compiled without the site's attribute catalog, and the examples in `data/plan-examples.json` are whatever plan last executed, including a plan that returned zero rows for a bad reason. `ExampleMemory` will offer that plan for a similar question. Seeds shipped in code are safe system-field examples. Learned rows are not reviewed.

The knowledge index is not in this prompt. A definition such as "what does exclusivity class mean?" is not answered from `backend/knowledge/` during chat. If the wording does not match a promotion search, the user gets a clarification or a help sentence instead of the approved note.

## What the Node implementation still has that Python does not

Commit `d827f67` is the last commit that contains the Node sources. Relevant files:

- `src/training/intent-prompt.md` and `src/training/assistant-prompt.md`
- `src/training/merchant-language.ts` (`ACTIVE_NOW_SCHEDULE`, exclusivity phrases)
- `src/promoIntentNaturalLanguage.ts` (`parseScheduleFilter`)
- `src/promotionFilter.ts` (`promotionScheduleMatches`)
- `src/promoQueryEngine.ts` (`normalizePromotion`, which read `startDate` only when it was a string on the promotion)

Python kept the schedule rule and a shortened prompt. It did not keep:

- the attribute catalog built from the promotions just loaded
- Node operators `starts_with`, `ends_with`, `true_only`, `false_only`, `false_or_unset`, `unset_only`
- the assistant tool loop (`search_sfcc_promotions`, `ai_create_or_update_promotion`, `ai_delete_promotion`)

Restoring that tool loop would not improve accuracy. `GeminiProvider.structured` sends no tools, and `PromotionIntelligence` does not execute tool calls. The Node loop also let the model narrate exact and near matches. Python's template cannot hallucinate an id, and it also cannot explain a rule it did not project.

## What is already guarded

- Plans that name an unregistered field are not executed (`AttributeRegistry.validate`).
- Ids in a plan must appear in the question or the previous authorized plan (`_bound_ids`).
- Chat mutation intents do not call SCAPI writes.
- `GroundedAnswers` will not answer a live promotion question from documents.
- Coupon `singleCode` is excluded from the wire dump.
- Search replies are limited to fields present on the fetched documents.

## Gap summary

| Question shape | Current result | Cause |
|---|---|---|
| "list enabled order promotions" | Live SCAPI list | `deterministic_intent` |
| "active promotion list" | Enabled promotions whose own dates are open or cover now | `parse_merchant_query` plus `schedule_match`. Campaign state is not applied. |
| "What offers are enabled right now?" | Gemini plan or a clarification | No synonym for "offers" / "right now" in code |
| Custom attribute by display name | Clarification, unless preconfigured | Attribute definitions are not loaded |
| "promotions in campaign X" | Not a relationship query | Assignment search is unused |
| "which promotions combine with X" | Not grounded | `getPromotionCompatibility` is unused |
| "explain the rule for promotion X" | Percentage or amount, or "no simple discount" | Other rule shapes stay raw JSON |
| "what does class exclusivity mean?" | Not routed to the knowledge index | Chat and RAG are separate |
| Same question asked another way after a bad plan | Risk of repeating the bad plan | `ExampleMemory` stores executed plans without review |
