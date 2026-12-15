# RAG retrieval gap analysis

Assessment date: 15 December 2026. The repository already has a PostgreSQL and pgvector index. This document records what that index retrieves, what chat retrieves, and why promotion status must stay on SCAPI.

## Two pipelines that do not meet

```text
Chat question
  -> ChatService.stream_turn
  -> deterministic parser or Gemini plan
  -> live SCAPI
  -> template reply

Knowledge question
  -> POST /api/v1/knowledge/answer
  -> GroundedAnswers.answer
  -> rag_chunks keyword and optional vector search
  -> quoted sentences, or a refusal
```

`create_app` in `backend/app/main.py` constructs both `ChatService` and, only when `PROMO_APP_RAG_DATABASE_URL` is set, `GroundedAnswers`. The chat service does not receive the knowledge service. A promotion question asked in the UI never becomes a vector query.

`GroundedAnswers.answer` in `backend/app/rag/answer.py` checks `_LIVE` before retrieval. Questions that look like "which promotions are active" or "is promotion X enabled" return status `live_data_required` and the sentence "Documentation cannot verify live promotions. Use the promotion catalog." That split is correct. The gap is that the catalog chat does not pick up the documentation questions the index could answer, and the index cannot see the catalog.

## What is stored

Migration `backend/migrations/versions/20261214_01_rag_index.py` creates two tables and no others.

`rag_sources` columns: `scope`, `id`, `model`, `uri`, `title`, `version`, `kind`, `category`, `approved`, `fingerprint`. Primary key `(scope, id, model)`. `approved` must be true. `kind` is `salesforce`, `project`, `internal`, or `example`. An `internal` source cannot use scope `public`.

`rag_chunks` columns: `scope`, `source_id`, `model`, `id`, `digest`, `ordinal`, `text`, `embedding` (`vector`), generated `dimensions`, generated `search_vector` (`to_tsvector('english', text)`). Primary key `(scope, source_id, model, id)`. Foreign key to `rag_sources` with `ON DELETE CASCADE`. GIN index `rag_chunks_search_vector`.

There is no column for organization id, site id, entity type, entity id, related ids, or a Salesforce last-modified time. Scope is a string of at most 96 characters chosen by the indexer, not a foreign key to a tenant table.

The corpus checked in for ingest is four markdown files:

- `backend/knowledge/promotion-search.md`
- `backend/knowledge/discount-rule.md`
- `backend/knowledge/account-manager.md`
- `backend/knowledge/write-confirmation.md`

`backend/app/rag/cli.py` indexes approved local snapshots. It is not scheduled, and it does not call SCAPI. Embeddings, when used, go through the Gemini embedding model named by `PROMO_APP_RAG_EMBEDDING_MODEL` (default `gemini-embedding-001` on `Settings`).

`Source` in `backend/app/rag/models.py` rejects a `salesforce` document whose host is not `developer.salesforce.com`, `help.salesforce.com`, or `trailhead.salesforce.com`. A promotion export, a site archive, and an instance hostname cannot be stored as kind `salesforce`. That constraint should stay. Those payloads are operational data, not documentation provenance.

## How a knowledge answer is built

`Retriever` in `backend/app/rag/retrieval.py` runs:

1. Keyword search on `search_vector`, filtered by scope, model, and optional kind and category.
2. Semantic search on `embedding` when an embedder is configured, with a similarity threshold.
3. A fused result labeled `hybrid`, `keyword_only`, or `keyword_degraded`.

`GroundedAnswers` then:

1. Drops chunks outside the caller's scopes and filters.
2. Splits chunk text into sentences.
3. Keeps a sentence only when it shares a non-stop word with the question, is between 20 and 640 characters, and fits a 4800-character budget.
4. Optionally asks Gemini, via `Picks`, to choose up to five sentence indexes. The system instruction forbids the model from producing claims.
5. Returns the chosen sentences as the answer, each with a citation (`source_id`, `chunk_id`, `uri`, `title`, `version`, `provenance`).

If no sentence overlaps, the status is `insufficient_evidence`. If the model picks nothing, the status is also `insufficient_evidence`. There is no reranker. There is no graph traversal. Evaluation of this path is `backend/app/rag/evaluate.py` against a fixture corpus, not against live promotions.

Local chat has been running with `app.state.knowledge` unset. In that configuration every knowledge call is HTTP 503 `knowledge_not_configured`. Chat itself does not depend on this.

## How a chat answer is retrieved

Chat retrieval is `AttributeRegistry.pushdown` plus `evaluate_search`:

1. `promotionsSearch` may receive a term query for `id`, `enabled`, or `exclusivity` only. Otherwise the query is `matchAllQuery`.
2. Pages are collected by `Promotions.scan` until the total is reached, a page is inconsistent, or the pagination deadline (45 seconds inside `collect`) stops the scan.
3. Rows that might match, but lack evidence, are loaded with `getPromotion` and sometimes `getCampaignPromotionAssignment` or `getPromotionDiscountRule`.
4. At most 60 detail calls run, under a 12-second timeout, eight at a time.
5. A row is a hit only when the predicate and the schedule both return true.

There is no full-text index of promotion names beyond the SCAPI `text` operator on `id` and `name` in `PROMOTION_SEARCH_FIELDS`. The chat planner does not currently emit that text query for a fuzzy name. Name matching, when it happens, is a Python predicate after the scan.

There is no vector search of promotion text, and there should not be one as a substitute for the predicate. A similar description is not evidence that a promotion is enabled or assigned.

Relationship questions are not a retrieval strategy. `assignmentsSearch` and `getPromotionCompatibility` are never selected from the intent. The only relationship read is the enrichment function `_related`.

Confidence on a chat result is the boolean `verified` plus a partial-result sentence. The reply does not include a per-row match method, a record version, or a sync timestamp, because the row was just read and was not versioned locally.

## Where context is lost

- Search hits on this site omitted dates for enabled promotions. The schedule decision is wrong unless enrichment runs and `schedule_match` treats missing dates as open. Enrichment is capped.
- Custom-attribute values may be present on `getPromotion` and still invisible to the planner, because the field is not in the registry.
- Assignment qualifiers are copied onto the promotion and the campaign-level lists are not retrieved in the same step, so inheritance cannot be shown.
- Rule JSON that is not a simple percentage or amount is fetched and then ignored by `_discount`.
- Documentation that would define exclusivity or qualifier match mode never reaches the chat model.
- `ExampleMemory` retrieves prior plans by token overlap. That is not the pgvector index. A short overlap on the word "promotions" can surface an unrelated plan. The file is not scoped by dataset version.

## Where context would be noise

Putting promotion exports into `rag_chunks` would give the model paragraphs that look like records and that go stale on the next Business Manager edit. `GroundedAnswers` would quote them. Chat would still be the path users actually use. Two copies of a promotion, one live and one embedded, will diverge. The current `live_data_required` refusal exists to prevent that.

The planning prompt already sends the operator list for every intent on every unrecognized question. Adding the four knowledge files, or a full attribute export, to that prompt would increase tokens without giving the executor a field it can filter. Attribute definitions belong in `AttributeRegistry`, not in the system prompt.

## What to reuse, and what not to add

Reuse, when a later gate is approved:

- `rag_sources` and `rag_chunks` for Dataset A (approved SFCC documentation and the existing `backend/knowledge/` notes) and for reviewed explanation snippets.
- `Retriever` keyword plus vector fusion for "what does this Business Manager term mean?"
- `GroundedAnswers` citation rules, including the refusal to answer live status from documents.
- `backend/app/rag/evaluate.py` as the pattern for a held-out score report.

Do not reuse the vector index as the system of record for promotions, campaigns, coupons, or assignments. Do not add a parallel embedding pipeline for the same SCAPI reads. Do not add a reranker until a held-out set shows that sentence overlap is the thing that fails. The current knowledge failures are mostly "the index is empty or unwired," not "the ranker ordered the wrong sentence."

Chat needs a retrieval choice in front of SCAPI, not a different database:

| Question | Retrieval that already exists | Wired to chat |
|---|---|---|
| Promotion id | `Promotions.get` | Yes, for an explicit id |
| Enabled or exclusivity | `promotionsSearch` term query | Yes |
| Class, schedule, rank, custom attribute | Search all, then Python predicate and enrichment | Partial. Attribute must be preconfigured. Schedule ignores campaign state |
| Campaign list | `campaignsSearch` | Yes, with little filtering |
| Promotions in a campaign | `getCampaignPromotionAssignments` or `assignmentsSearch` | No |
| Combinable promotions | `getPromotionCompatibility` | No |
| Coupon codes | `getCouponCodes` | No |
| Term definition | `rag_chunks` | No |
| Similar marketing description | Not implemented | No, and a vector guess must not count as a match |
