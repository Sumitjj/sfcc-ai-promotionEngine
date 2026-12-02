# promotion-agent-tool (Phase 1)

Standalone Node.js + TypeScript agent for SFCC promotions via SCAPI `pricing/promotions/v1` (HTTP PUT). Does not touch SFRA cartridges or dw.json.

## Setup
```bash
cd promotion-agent-tool
npm install
cp .env.example .env   # fill in values
npm run dev            # http://localhost:3000
```
Production: `npm run build && npm start`.

## CSV
Columns: `promotionId,name,promotionClass,enabled,siteId,calloutMsg,details,startDate,endDate`
(required: first four). In chat: "Process promotions.csv", or use Attach CSV in the UI.

## Notes
- Discount rules, product/category qualifiers and campaign linking are configured in Business Manager.
- Request body shape (promotionClass casing, `{ default }` maps for calloutMsg/details) lives in `buildBody()` and `PROMOTION_CLASS_WIRE` in `src/scapiClient.ts`; verify against the current SCAPI Promotions API reference.
