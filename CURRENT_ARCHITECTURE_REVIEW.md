# Current architecture review

Assessment date: 15 December 2026. This document describes the Python application as it exists in this repository. It does not propose code changes. Existing design notes remain in `ARCHITECTURE.md`, `AI_ARCHITECTURE.md`, `RAG_ARCHITECTURE.md`, `API_MAPPING.md`, and `SFCC_INTEGRATION.md`.

## What the application is

The server is a FastAPI application created by `create_app` in `backend/app/main.py`. The browser in `public/` talks to the same process. Promotion facts in chat come from a live Salesforce B2C Commerce SCAPI call. They do not come from PostgreSQL.

```text
Browser
  -> /api/chat or /api/chat/stream
      -> ChatService.stream_turn
          -> deterministic_intent
          -> otherwise PromotionIntelligence.resolve
              -> parse_merchant_query, or Gemini structured plan
              -> Promotions / Campaigns / Coupons / Rules / Assignments
  -> /api/v1/knowledge/answer
      -> GroundedAnswers
          -> rag_sources / rag_chunks
```

`ChatService` never calls `GroundedAnswers`. `GroundedAnswers.answer` in `backend/app/rag/answer.py` refuses questions that look like a live promotion list and returns status `live_data_required`.

## API surface

Routers are mounted in `create_app`. The business router is included at both `/api/v1` and `/api`. The Business Manager and knowledge routers are included only at `/api/v1`.

| Route family | Module | Role |
|---|---|---|
| `GET /healthz`, `GET /livez`, `GET /readyz`, optional `GET /metrics` | `backend/app/main.py` | Process and dependency checks |
| `GET /api/defaults` and `/api/v1/defaults` | `create_app` | Site id, organization id, and whether Gemini is configured. Credentials are not returned. |
| `POST /api/chat`, `POST /api/chat/stream`, `GET /api/chat/history`, `POST /api/chat/clear` | `backend/app/api/chat.py` | Chat. The same paths exist under `/api/v1`. |
| `POST /api/promotions/list`, `/get`, `/discount-rule`, `/campaign`, `/coupons` | `backend/app/api/promotions.py` | Direct catalog reads used by the existing UI. |
| `POST /api/promotions/upsert`, `/delete` | `backend/app/api/mutations.py` | Preview, confirm, and execute writes. Chat does not call these. |
| `POST /api/v1/bm/promotion-assistant/chat` and `GET .../health` | `backend/app/api/bm.py` | Signed Business Manager entry to the same chat service. |
| `POST /api/v1/knowledge/answer` | `backend/app/api/knowledge.py` | Approved-document answers. Returns 503 when `PROMO_APP_RAG_DATABASE_URL` is unset. |

`ChatBody` in `backend/app/api/chat.py` ignores extra fields. A browser `sfccConfig` or `pendingConfirmation` cannot choose the Salesforce site or authorize a write. The site comes from server configuration and the caller's access scope.

## Chat orchestration

`ChatService.stream_turn` in `backend/app/services/chat.py` does this:

1. Reject a message that is not text or is longer than 4000 characters.
2. Load a process-local session from `ChatSessionStore`. Sessions are keyed by actor and site. They are not stored in PostgreSQL.
3. Run `deterministic_intent`. Recognized forms are help, a promotion id detail, a follow-up such as "only the enabled ones", a count of enabled or disabled promotions, and `list` / `show` / `find` / `count` with the words all, enabled, disabled, archived, product, order, or shipping.
4. If that parser returns `unsupported`, call `PromotionIntelligence.resolve` in `backend/app/ai/advanced.py`.
5. Execute the resulting read against SCAPI, or tell the user that chat does not perform writes.
6. Record the user text, the reply, and an optional saved plan on the in-memory session.

`deterministic_intent` does not understand "active", "running", or "live". Those phrases fall through to `parse_merchant_query` in `backend/app/ai/merchant_language.py`, which maps a closed set of phrasings onto enabled plus a schedule. Anything else is sent to Gemini when a provider is configured.

Follow-ups that start with "now", "only", "same", "those", or "them" can revise the previous validated plan. The revision is limited to enabled, disabled, and promotion class.

## Planner and model

`IntentType` in `backend/app/ai/planner.py` has eleven values:

- `PROMOTION_SEARCH`, `PROMOTION_DETAILS`, `PROMOTION_COMPARISON`, `PROMOTION_ANALYSIS`
- `PROMOTION_RULE_SEARCH`
- `CAMPAIGN_SEARCH`, `COUPON_SEARCH`
- `PROMOTION_CREATE`, `PROMOTION_UPDATE`, `PROMOTION_DELETE`
- `HELP`

`INTENT_REGISTRY` binds each intent to one SCAPI operation id. Search intents use `AttributeRegistry.pushdown`. For `promotionsSearch`, the only fields that may be sent to Salesforce are `id`, `enabled`, and `exclusivity` (`_PUSH_FIELDS`). Promotion class, dates, rank, qualifiers, and custom attributes are filtered in Python by `AttributeRegistry.predicate` after `evaluate_search` in `backend/app/ai/lookup.py`.

`evaluate_search` pages the search, then enriches up to 60 rows whose membership is still unknown. Enrichment is bounded by a 12-second timeout and a concurrency of 8. A row that is still unknown when the timeout fires is not counted as a hit, and the result is marked partial.

Gemini is called only from `PromotionIntelligence.resolve`, through `GeminiProvider.structured` in `backend/app/ai/provider.py`. The requested object is `GeminiProposal` in `backend/app/ai/advanced.py`. The full recursive plan schema was rejected by Gemini with HTTP 400 because the schema had too many states, so the provider schema is a flat list of at most 8 nodes. A node value may be a string, a boolean, or an int. The application rebuilds the recursive plan only after that payload validates.

The system instruction is assembled by `workbench_prompt()` from three pieces:

- `_CONTRACT` in `backend/app/ai/advanced.py`
- `backend/app/ai/prompts/intent.md`
- `backend/app/ai/prompts/assistant.md`

The model returns a plan. It does not call tools, and it does not write the user-facing paragraph. Search replies are produced in `_execute` as `Found N matching promotions`, plus a short field summary. Mutation intents return a sentence that points the user at the promotion editor. Chat never calls `MutationService`.

When a plan has been executed for a list, count, or inspect, `ExampleMemory.remember` in `backend/app/ai/examples.py` appends the question and the compact plan to `data/plan-examples.json`, scoped by site. The next Gemini call receives up to six similar items from that file plus a fixed seed list, ranked by token overlap. Those items are labeled untrusted examples. They are not reviewed by a person before they are stored.

## Salesforce integration

`backend/app/integrations/sfcc/registry.py` is the only catalog of HTTP operations. `backend/app/integrations/sfcc/adapters.py` calls them through `ScapiClient`. `backend/app/integrations/sfcc/oauth.py` obtains Account Manager client-credentials tokens. Read scope is `sfcc.promotions`. Write scope is `sfcc.promotions.rw`. Catalog and object-definition reads use separate scopes and are not on the chat path.

Operations the registry actually declares include:

- Promotions: `promotionsSearch`, `getPromotion`, create, update, delete
- Rules: `getPromotionDiscountRule` and the write variants, marked tenant-gated
- Compatibility: `getPromotionCompatibility` and the write variants
- Campaigns: `campaignsSearch`, `getCampaign`, and campaign writes
- Assignments: `getCampaignPromotionAssignments`, `getCampaignPromotionAssignment`, `assignmentsSearch`, and assignment writes
- Coupons: `couponsSearch`, `getCoupon`, `getCouponCodes`, and coupon writes
- Catalogs: `getCatalogs`, `getCatalog`
- Metadata: `getAttributeDefinitions`

`PROMOTION_SEARCH_FIELDS` documents that Salesforce search criteria known to this client are `id`, `name`, `enabled`, and `exclusivity`. `promotionClass` is sortable, not an allowlisted filter. `PROMOTION_ENRICHMENT` records where dates, custom attributes, discounts, campaigns, coupons, and compatibility are expected to come from when they are absent on a search hit.

Typed documents in `backend/app/integrations/sfcc/wire.py` use `extra="allow"`. A field that Salesforce returns but the model does not declare is preserved on the Python object, but the planner will not filter it unless `FIELD_METADATA` or `PROMO_APP_CUSTOM_PROMOTION_FIELDS` names it.

`Promotion` declares `id`, `name`, `promotionClass`, `enabled`, `archived`, `exclusivity`, and `assignmentInformation`. `Campaign` declares `campaignId`, `enabled`, and id lists for coupons, customer groups, and source-code groups. `Assignment` declares `promotionId`, `campaignId`, and `schedule`. `Coupon` declares `couponId`, `type`, and `enabled`; `singleCode` is excluded from serialized output. `Rule.promotionRule` and `Assignment.schedule` are open JSON objects.

There is no customer-group search, source-code search, slot-configuration read, A/B-test read, or shopper-basket evaluation in this registry. Those questions cannot be answered by adding a prompt sentence.

## Custom attributes

`Settings.custom_promotion_fields` in `backend/app/config.py` is empty unless `PROMO_APP_CUSTOM_PROMOTION_FIELDS` is set. `create_app` copies that tuple into `AttributeRegistry`. `getAttributeDefinitions` is implemented on `Attributes` in `adapters.py` and covered by `backend/tests/test_scapi.py`. Nothing in chat or ingest calls it. A question about a `c_*` field that was not configured is rejected as an unknown field rather than resolved from the instance.

## PostgreSQL and retrieval

The only migration is `backend/migrations/versions/20261214_01_rag_index.py`. It creates:

- `rag_sources`, primary key `(scope, id, model)`, with `kind` limited to `salesforce`, `project`, `internal`, or `example`
- `rag_chunks`, primary key `(scope, source_id, model, id)`, with a `vector` embedding, a generated `dimensions` column, a generated English `search_vector`, and a GIN index `rag_chunks_search_vector`

There are no tables for promotions, campaigns, coupons, assignments, custom attributes, ingestion jobs, or evaluation results.

`PROMO_APP_RAG_DATABASE_URL` must be a `postgresql+asyncpg` URL. When it is absent, `app.state.knowledge` stays `None` and chat still runs. Local use of this project has been in that mode. Indexing is a manual command, `backend/app/rag/cli.py`, over the four files in `backend/knowledge/`: `promotion-search.md`, `discount-rule.md`, `account-manager.md`, and `write-confirmation.md`.

`Retriever` in `backend/app/rag/retrieval.py` runs keyword search and, when an embedder is present, vector search. `GroundedAnswers` then keeps sentences that share a term with the question and optionally asks Gemini to pick evidence indexes. The answer text is the quoted sentences, not a generated claim about a promotion.

`Source` in `backend/app/rag/models.py` accepts kind `salesforce` only when the URI host is `developer.salesforce.com`, `help.salesforce.com`, or `trailhead.salesforce.com`. A Salesforce promotion export cannot be inserted as a `salesforce` source under this rule.

## Memory, cache, and operations

- Conversation memory: `ChatSessionStore` in `backend/app/services/chat.py`. Process-local, with a TTL, a session cap, and a turn cap. Cleared by `/api/chat/clear`. Not shared across processes.
- Plan memory: `ExampleMemory` at `data/plan-examples.json`. Site-scoped, file-backed, lexical. Gitignored.
- Promotion cache: `PromotionCache` in `backend/app/services/promotions.py`, with optional Redis through `backend/app/services/shared_cache.py`. This cache serves the catalog endpoints. Chat search uses `Promotions.scan` directly.
- Mutation journal: SQLite, used by `MutationService`. Writes require a server-side confirmation bound to the actor, site, target, and payload.
- Logs: structlog in `backend/app/telemetry.py`, including `request_id` and SCAPI operation name, status, and duration. Tokens and client secrets are not logged by these events.
- Limits: body size, per-actor read and write rates, SCAPI transport timeouts, and the chat deadline on `ChatService` (default 30 seconds).
- Identity: OIDC when configured. On a local environment with no identity settings and a loopback client, `get_access` in `backend/app/api/deps.py` grants a local operator. That exception is not used when an identity verifier is configured, and it is not used off loopback.

## Tests and existing documentation

Automated coverage lives under `backend/tests/`. Relevant suites include `test_ai_execution.py`, `test_ai_replay.py`, `test_plan_examples.py`, `test_query_planner.py`, `test_scapi.py`, `test_rag_core.py`, `test_rag_postgres.py`, `test_knowledge_answer.py`, `test_legacy_chat.py`, and `test_mutations.py`. The intent replay fixture is `backend/tests/fixtures/intent_golden.json`. RAG quality numbers in the migration notes were measured on the four-document corpus, not on live promotion questions.

The Node.js server is not in the working tree. Commit `d827f67` still contains `src/training/intent-prompt.md`, `src/training/merchant-language.ts`, `src/promotionFilter.ts` (`promotionScheduleMatches`), and `src/promoIntentLlm.ts`. The Python prompts are a shortened form of that training text. The Python executor is not the Node tool loop.
