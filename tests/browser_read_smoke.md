# Browser smoke: Python with mocked Salesforce

From the repository root with the locked Python environment installed:

```powershell
$env:PYTHONPATH = (Join-Path $PWD 'backend')
& .\backend\.venv\Scripts\python.exe tests\browser_read_smoke.py
```

Open `http://127.0.0.1:8786/`. This serves the existing `public/` bundle and calls the real Python routes. Salesforce is mocked in-process; a test-only dependency supplies a scoped reader. This does not verify a deployed OIDC gateway, Gemini, or live merchant data. The fixture cannot dispatch mutations.

Observed in the migrated UI:

1. The initial catalog showed two promotions. Opening `fixture-spring` displayed its localizable name, enabled state, class and `Offer Type` custom attribute.
2. The discount-rule tab displayed its fixture 404 without replacing the successful promotion detail.
3. Chat question “How many enabled order promotions are there?” initially received the unsupported reply. After fixing the deterministic count grammar and adding a regression test, the browser received HTTP 200 on `/api/chat/stream`, displayed “Found 1 matching promotion,” and showed one result out of two on the site.
4. Clearing chat removed the displayed turn, and `/api/chat/clear` returned HTTP 200. Server-confirmation safety is tested separately in the [frontend unit tests](frontend-confirmation.test.cjs) and [Python mutation suite](../backend/tests/test_mutations.py).
