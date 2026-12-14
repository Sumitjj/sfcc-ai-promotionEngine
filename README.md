# Promotion Intelligence (SFCC)

Node.js + TypeScript workbench for **Salesforce B2C Commerce promotions**: natural-language chat, SCAPI list/filter/CRUD, and a cached promotion catalog (Redis optional, disk fallback).

## Setup

```bash
npm install
cp .env.example .env   # SFCC + Gemini credentials
npm run dev            # default http://localhost:3000 (see PORT in .env)
```

Production: `npm run build && npm start`.

## Features

- **AI Assistant** — Gemini parses intent; list/filter runs against the local promotion cache (minimal SCAPI per chat turn).
- **Explorer** — Dashboard table, column filters, promotion CRUD via UI modals.
- **Cache** — Sync reloads the catalog from SFCC; 24h TTL (`PROMO_CACHE_*` in `.env.example`).

## Notes

- Promotion shells are managed through SCAPI `pricing/promotions/v1`. The promotion view also requests `getPromotionDiscountRule`. On instances where that operation is not enabled, Salesforce returns 404 even when the promotion exists.
- Configure `SFCC_*` and `GEMINI_API_KEY` in `.env` or in the in-app Configuration panel.