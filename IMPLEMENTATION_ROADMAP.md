# Implementation roadmap

Assessment date: 15 December 2026. Gate 1 is this set of documents. No application code, schema, or prompt change is part of Gate 1.

The goal is a promotion assistant that answers from the Salesforce data this client can actually read, and that says when it cannot. The goal is not a second copy of Business Manager and not a fine-tuned model.

## What stays

- FastAPI chat, the browser in `public/`, and the `/api` plus `/api/v1` routes.
- `ScapiClient`, `registry.py`, and `adapters.py`. New reads must be new calls to operations already in `OPERATIONS`, or a documented addition after the instance and the official schema both confirm the endpoint.
- Live promotion status from SCAPI at request time. `rag_chunks` does not become the source of those rows.
- The compact `GeminiProposal` schema. The full schema was rejected by the provider.
- Server-side write confirmation. Chat continues to classify mutations and not execute them.
- Tenant and site selection from server configuration and `Access`, never from the browser body.

## Gate 1 — assessment

Done when these files exist and match the code:

- `CURRENT_ARCHITECTURE_REVIEW.md`
- `AI_ACCURACY_GAP_ANALYSIS.md`
- `SFCC_DATA_COVERAGE_MATRIX.md`
- `RAG_RETRIEVAL_GAP_ANALYSIS.md`
- `IMPLEMENTATION_ROADMAP.md`

Stop here until that reading is accepted. The steps below are the recommended order. They are not authorized by this gate.

## Gate 2 — metadata and the reads that already exist

Do these in order. Each one is a change to the current planner or to `PromotionIntelligence`, not a new service.

1. At startup, call `Attributes.list` for object type `Promotion`. Register every returned attribute id on `AttributeRegistry` with the type the payload actually contains. If the payload has only an id, mark the display name, description, and allowed values unknown. Do not invent a business definition, and do not put project-specific names such as `offerType` in the prompt. After this, a new attribute is usable on the next sync without a prompt edit. Values still come from `getPromotion`, not from the model.

2. When a promotion search copies assignment fields, keep the source on the row: assignment versus campaign. Stop using `setdefault` in a way that hides which payload supplied `customerGroups`, `coupons`, and `sourceCodeGroups`. Read `Campaign.get` only when the question needs the campaign lists or campaign enabled state.

3. Route questions that name one promotion id and ask about combinations through the existing `getPromotionCompatibility` adapter. Route a known coupon id's codes through `getCouponCodes`. Route "promotions assigned to campaign X" through `getCampaignPromotionAssignments` or `assignmentsSearch`. If the campaign id was a name rather than an id, ask for the id. Do not fuzzy-match it into a fact.

4. Extend `schedule_match` only after the campaign read succeeds. Active then means the promotion is enabled, the promotion or assignment schedule covers now, and the campaign is enabled and inside its window. If the campaign read fails or returns no schedule evidence, the reply must say the campaign state is unknown. Do not call that promotion live.

5. Add a small in-code synonym table for phrases that mean the same as the plans already implemented: "offers", "ongoing", "running", "live", and "right now". Do not grow `intent.md` to cover them. Keep unrecognized custom-attribute wording on the Gemini path so the registry, not the prompt, decides the field.

Validate against the configured site: attribute ids returned by `getAttributeDefinitions` match ids seen on `getPromotion`; an active list states when campaign state was not read; a campaign assignment list returns the promotion ids from that operation and no others.

Do not add OCAPI, a site-archive importer, or tables named `promotions` and `campaigns` in this gate. The coverage matrix shows those would duplicate SCAPI or invent sources.

## Gate 3 — reasoning on payloads already returned

Only if Gate 2 still leaves those questions wrong:

- Interpret `promotionRule` JSON beyond percentage and amount: fixed price, bonus, tiers, and product blocks, using keys that a captured response actually contains. Unsupported shapes stay "the discount-rule response did not contain a supported rule," not a guessed Buy X/Get Y.
- Compare campaign qualifier lists with assignment qualifier lists and label each id direct or campaign-level.
- Compare two promotion ids the user typed, including exclusivity and the compatibility lists.
- State in the reply that configured combinability is not basket applicability.

Still no shopper context, price book, or source-code value lookup. Those operations are not in the registry.

## Gate 4 — language and examples, without fine-tuning

- Split example storage. Seeds and expert-reviewed plans may be shown to the model. `data/plan-examples.json` must not accept a plan until a person marks it approved, or it must stop being retrieved. An automatic store of every executed plan can repeat a wrong interpretation.
- Keep evaluation questions in a separate file that `ExampleMemory` does not read.
- Route definition questions ("what does class exclusivity mean?") to the existing `GroundedAnswers` path when the index is configured, and keep the `live_data_required` refusal for status questions.
- Do not start a fine-tune. Gemini is used here as a structured-extraction API. A training job needs a measured baseline, a provider that supports the job, a cost estimate, and an explicit approval. None of those exist yet. Live rows must not be the training set.

## Gate 5 — measurement and operations

Extend the pattern in `backend/app/ai/evaluate.py` and `backend/app/rag/evaluate.py`. The held-out file should record, per question: expected intent, expected entities, expected operation, and whether specific promotion ids are required. The runner should record the intent actually chosen, the ids returned, whether the reply was partial, latency, and token counts from the provider metadata. It should not score a reply as correct because the wording sounded plausible.

Categories to include, using data the client can actually read:

- Enabled, class, and schedule phrasing variants
- A custom attribute that was discovered from metadata, including a display name that maps to one id and one that maps to two
- Campaign assignment list
- Compatibility list for one id
- Coupon id versus a request for codes
- A question whose field is not in the registry
- A question about basket applicability, which must be refused
- A follow-up that changes only class or enabled

Report intent accuracy, id precision and recall, grounded versus refused, latency, and tokens. Do not publish a single accuracy percentage as the result.

Operational pieces already present and worth exposing in the existing UI, rather than a new application: last SCAPI error class, whether the knowledge index is configured, the attribute-registry count after sync, and the partial-result flag. Do not log tokens that contain secrets, coupon codes, or the Gemini API key. `singleCode` and `CouponCode.code` are already excluded from default dumps; keep them that way.

Ingestion completeness, in this design, means "the attribute-definition sync and the live read succeeded," not "a warehouse snapshot was published." A warehouse is a later decision and needs evidence that request-time SCAPI cannot meet the latency or completeness bar. That evidence is not in this assessment.

## Explicitly out of scope until a later decision

- Replacing PostgreSQL, or adding promotion tables that mirror SCAPI
- A graph database
- Fine-tuning and a training-job runner
- OCAPI, Business Manager XML import, or an unofficial endpoint
- Mixing sites, or treating sandbox data as production
- Restoring the Node tool-calling loop
- Claiming storefront or basket results from configuration

## Success check

The assistant is improved when the evaluation file shows fewer wrong ids and fewer silent clarifications on the questions Gate 2 and Gate 3 claim to support, and when unsupported questions are refused with the missing source named. Existing chat, catalog, and mutation tests must still pass. A handful of manual questions is not that demonstration.
