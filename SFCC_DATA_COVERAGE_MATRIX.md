# SFCC data coverage matrix

Assessment date: 15 December 2026. Sources of truth for this matrix are `backend/app/integrations/sfcc/registry.py`, `backend/app/integrations/sfcc/wire.py`, `backend/app/integrations/sfcc/adapters.py`, and `FIELD_METADATA` in `backend/app/ai/planner.py`.

"Available" means the operation is declared and a response field is either a declared model field or preserved because `WireDocument` allows extra JSON. It does not mean the chat planner can filter the field. "Last synchronized" is not applicable to chat: there is no promotion ingestion job. Chat reads SCAPI during the request. The optional PostgreSQL index does not store these rows.

A live sample on the configured site (15 December 2026) is cited where it changes the practical result. Record bodies were not stored.

## Promotion

| Field | SFCC source | Available | Retrieval method | Used by chat | Last synchronized |
|---|---|---|---|---|---|
| Promotion id | `promotionsSearch`, `getPromotion` | Yes. `Promotion.id` | Search hit, then `Promotions.get` | Yes. Exact id and text search on the catalog API | Request time |
| Name | Same | Yes. Localized `name` | Search or get | Yes, when the plan filters or projects `name` | Request time |
| Promotion class | Same | Yes. `product`, `order`, or `shipping` | Search hit usually includes it. Not an allowlisted `promotionsSearch` filter (`PROMOTION_SEARCH_FIELDS`) | Yes, as a Python predicate | Request time |
| Enabled | Same | Yes | Search can push `enabled` | Yes | Request time |
| Archived | Same | Yes | Get or search extra. Not pushed | Yes, on the deterministic catalog path | Request time |
| Exclusivity | Same, also `getPromotionCompatibility` | Yes on the promotion document | Search can push `exclusivity` | Yes for the promotion field. Compatibility lists are not read by chat | Request time |
| Assignment information | `getPromotion` | Yes. `assignmentInformation` object | `Promotions.get` | Yes. `_related` reads `campaignId` from it | Request time |
| Tags | `PromotionCreate` declares them on write | Not declared on the read model. Kept only if SCAPI sends them as extra JSON | `getPromotion` | Planner lists `tags` with source `getPromotion`. No guarantee the search hit contains them | Request time |
| Start date, end date | Often absent on the promotion. `PROMOTION_ENRICHMENT` says detail or assignment schedule | Sometimes extra JSON. On this site, enabled search hits had neither date. Other hits had calendar dates without a timezone | `schedule_match` after optional `Assignments.get` | Yes for `active_now`, `upcoming`, and `expired` | Request time |
| Rank | Assignment | Not on `Promotion`. Copied in `_related` when the assignment payload has it | `getCampaignPromotionAssignment` | Only if the plan names `rank` and enrichment runs | Request time |
| Currency | Not declared on `Promotion` | Only as extra JSON if present | `getPromotion` | Planner field `currencyCode` has no dedicated source operation | Request time |
| Creation date, last modified | Not declared on the read model | Only as extra JSON if present | `getPromotion` | Planner fields exist. Search pushdown cannot filter them | Request time |
| Callout, description, details, image | Not declared | Only as extra JSON if SCAPI sends them | `getPromotion` | Not in `FIELD_METADATA` | Not retrieved for chat |
| Refinable, qualifier match mode | Not declared | Unknown until a response is inspected. Not modeled | No chat read | No | Not retrieved |
| Custom attributes `c_*` | Promotion document and object definitions | Extra JSON on the promotion when SCAPI returns them. Definitions are a separate operation | `getPromotion` for values. `getAttributeDefinitions` for metadata, unused by chat | Only names listed in `PROMO_APP_CUSTOM_PROMOTION_FIELDS` | Not synchronized |
| Discount rule | `getPromotionDiscountRule` | `Rule.promotionRule` plus product qualifier JSON | `Rules.get` | Only when the plan is `PROMOTION_RULE_SEARCH` for a known id, and only percentage or amount is explained | Request time |
| Combinable and mutually exclusive ids | `getPromotionCompatibility` | `Compatibility.combinablePromotions`, `mutuallyExclusivePromotions`, `exclusivityGroup` | `Compatibility.get` | Not called by chat | Not retrieved for answers |
| Active on the storefront | Script API: campaign active, promotion enabled, and schedule | Not a SCAPI field on `Promotion` | Derived. Current derivation ignores campaign enabled | Partial. See `schedule_match` | Request time |

## Campaign

| Field | SFCC source | Available | Retrieval method | Used by chat | Last synchronized |
|---|---|---|---|---|---|
| Campaign id | `campaignsSearch`, `getCampaign` | Yes. `Campaign.campaignId` | `Campaigns.search`, `Campaigns.get` | Yes for an unfiltered or weakly filtered campaign list | Request time |
| Enabled | Same | Yes | Search hit or get | The campaign model has the field. Chat does not apply it when judging a promotion active | Request time |
| Description, start, end | `CampaignWrite` declares them for writes | Not declared on the read model. Preserved as extra JSON if present | `getCampaign` | Not chat filters | Request time only if the caller uses the promotions API campaign route |
| Coupons, customer groups, source-code groups | `getCampaign` | Yes, as id lists on `Campaign` | `Campaigns.get` | Not joined to promotions. Assignment enrichment is a different payload | Request time |
| Assigned promotions | `getCampaignPromotionAssignments`, `assignmentsSearch` | Operations exist. `Assignment` declares promotion id, campaign id, and schedule | Adapters `Assignments.list` and `Assignments.search` | Not used to answer "promotions in campaign X" | Not retrieved for that question |
| Slots, sorting rules, stores | Not in `OPERATIONS` | No | None | No | Not available in this client |
| Campaign custom attributes | Object definitions, if the object type is exposed | `getAttributeDefinitions` could be pointed at a campaign object type. It is not called | None in chat | No | Not synchronized |
| A/B test container | Not in `OPERATIONS` | No | None | No | Not available in this client |

## Assignment and qualifiers

| Field | SFCC source | Available | Retrieval method | Used by chat | Last synchronized |
|---|---|---|---|---|---|
| Link between campaign and promotion | `getCampaignPromotionAssignment` | Yes | `Assignments.get` | Yes, inside `_related`, and only when a promotion search needs dates or qualifiers | Request time |
| Schedule, including recurrence | Assignment `schedule` JSON. Write model `Schedule` has start, end, and recurrence | Read model types `schedule` as an open object. Recurrence is not interpreted | `Assignments.get` | Start and end only, and only to fill missing promotion dates | Request time |
| Coupons on the assignment | Assignment payload | Copied if present | `Assignments.get` | Flattened onto the promotion. Source is not stored | Request time |
| Customer groups on the assignment | Assignment payload | Copied if present | `Assignments.get` | Same flattening. Not compared with `Campaign.customerGroups` | Request time |
| Source-code groups on the assignment | Assignment payload | Copied if present | `Assignments.get` | Same flattening | Request time |
| Required qualifier / match mode | Not declared | Unknown unless present as extra JSON | No parser | No | Not retrieved |
| Inherited versus direct | Two payloads: campaign and assignment | Both can be read | No function compares them | No. `_related` uses `setdefault` and drops the distinction | Not represented |

On this site, several assignment reads returned an empty schedule. One `getCampaignPromotionAssignment` returned HTTP 500. Empty and failed reads are not the same: an empty schedule currently leaves the promotion dates open; a failed read leaves the campaign state unknown and the reply does not say so.

## Coupon

| Field | SFCC source | Available | Retrieval method | Used by chat | Last synchronized |
|---|---|---|---|---|---|
| Coupon id | `couponsSearch`, `getCoupon` | Yes | `Coupons.search`, `Coupons.get` | Yes for `COUPON_SEARCH` | Request time |
| Type | Same | Yes. `single_code`, `multiple_codes`, `system_codes` | Search or get | Yes, if the plan filters `type` | Request time |
| Enabled | Same | Yes | Search or get | Yes | Request time |
| Description | Not on the read model | Extra JSON only | `getCoupon` | Planner lists `description`. It is not a declared field | Request time |
| Single code | `getCoupon` | Modeled and then excluded from dumps (`exclude=True`, `repr=False`) | Not projected | No | Not shown |
| Coupon codes | `getCouponCodes` | `CouponCode.code` is `repr=False`. `issued` and `redemptionCount` are declared | `Coupons.codes` | Not used by chat | Not retrieved for answers |
| Redemption limits, per-customer limits, dates | Not declared | Not modeled | No operation in `OPERATIONS` for redemption search | No | Not available in this client |
| Which promotions use a coupon | Assignment or campaign id lists | Indirect. No reverse index | Would require scanning assignments | No | Not retrieved |
| Coupon custom attributes | Object definitions | Operation exists, unused | `getAttributeDefinitions` | No | Not synchronized |

Coupon id and coupon code are different fields. Chat can search coupon objects. It does not search codes.

## Source code and customer group

| Field | SFCC source | Available | Retrieval method | Used by chat | Last synchronized |
|---|---|---|---|---|---|
| Source-code group id on a campaign or assignment | Campaign and assignment payloads | Id lists only | `getCampaign` or `getCampaignPromotionAssignment` | Id list can be copied onto a promotion during enrichment | Request time |
| Source-code values, patterns, dates, price books, redirects | Not in `OPERATIONS` | No | None | No. Must not be inferred from a group id | Not available in this client |
| Customer-group id on a campaign or assignment | Campaign and assignment payloads | Id lists only | Same as source-code groups | Same | Request time |
| Customer-group name, type, dynamic rules, membership | Not in `OPERATIONS` | No | None | No. Membership must not be inferred from the group id | Not available in this client |

## Metadata

| Field | SFCC source | Available | Retrieval method | Used by chat | Last synchronized |
|---|---|---|---|---|---|
| System object attribute id | `getAttributeDefinitions` | `AttributeDefinition.id` only. Display name, type, mandatory, localizable, and value set are not declared on the model | `Attributes.list` | Not called | Not synchronized |
| Searchable flag for a custom attribute | Not in the attribute model | Unknown. `PROMOTION_SEARCH_FIELDS` does not include `c_*` | n/a | Custom attributes are post-filtered, not pushed to `promotionsSearch` | n/a |

## What this client must not claim

The following are absent from `OPERATIONS`. An answer that states them as facts would be fabricated:

- Customer-group search and customer membership
- Source-code values, patterns, and price-book assignment
- Coupon redemption search
- Campaign slot configurations and sorting rules
- A/B-test assignments
- Shopper, basket, price-book, or storefront applicability
- A stored "last synchronized" time for promotion rows

Write models such as `PromotionCreate`, `CampaignWrite`, and `Schedule` show fields this application can send on a mutation. They are not evidence that the read model or the chat planner exposes those fields.
