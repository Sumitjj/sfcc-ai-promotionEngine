FROM python:3.12-slim-bookworm AS dependencies
COPY --from=ghcr.io/astral-sh/uv:0.10.12 /uv /usr/local/bin/uv
WORKDIR /opt/promotion
ENV UV_PYTHON_DOWNLOADS=never
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --python /usr/local/bin/python

FROM python:3.12-slim-bookworm
WORKDIR /opt/promotion
ENV PATH="/opt/promotion/.venv/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1
RUN groupadd --gid 10001 promotion \
    && useradd --uid 10001 --gid promotion --no-create-home --system promotion \
    && install -d -m 0700 -o promotion -g promotion /var/lib/promotion
COPY --from=dependencies /opt/promotion/.venv .venv
COPY app ./app
COPY alembic.ini .
COPY migrations ./migrations
COPY knowledge ./knowledge
USER promotion
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s \
    CMD ["python", "-c", "from urllib.request import urlopen; urlopen('http://127.0.0.1:8000/readyz', timeout=4).close()"]
CMD ["uvicorn", "app.main:create_app", "--factory", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--no-proxy-headers", "--no-access-log", "--limit-concurrency", "256", "--timeout-graceful-shutdown", "30"]
