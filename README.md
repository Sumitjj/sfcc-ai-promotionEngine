# Promotion Intelligence (SFCC)

Python workbench for Salesforce B2C Commerce promotions. It serves the existing browser UI, the promotion catalog, chat, and confirmed promotion changes.

## Run locally

Python 3.12 and [uv](https://docs.astral.sh/uv/) 0.10.12 are required. From the repository root in PowerShell:

```powershell
cd backend
uv sync --locked --python 3.12
$env:PROMO_APP_FRONTEND_DIR = (Resolve-Path ..\public)
uv run --locked uvicorn app.main:create_app --factory --host 127.0.0.1 --port 8000 --no-access-log
```

Open `http://127.0.0.1:8000/`. `/healthz`, `/livez`, and `/readyz` work without external services. Promotion and chat routes need the `PROMO_APP_SFCC__*` and `PROMO_APP_IDENTITY__*` settings in `backend\.env`; see `.env.example`. Stop the server with Ctrl+C.

The Node.js server has been removed. Its browser assets remain in `public/` and are served by this application.
