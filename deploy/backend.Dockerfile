FROM python:3.12-slim-bookworm
COPY --from=ghcr.io/astral-sh/uv:0.13.4 /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends curl libgomp1 && rm -rf /var/lib/apt/lists/*
WORKDIR /srv/backend
COPY backend/pyproject.toml backend/uv.lock ./
RUN uv sync --locked --no-dev --no-cache
COPY scripts/tokenizer.sh /srv/scripts/
RUN bash /srv/scripts/tokenizer.sh --model && chmod 644 /srv/.local/*
COPY backend/app app
COPY backend/migrations migrations
COPY backend/alembic.ini .
ENV PATH="/srv/backend/.venv/bin:$PATH" PYTHONDONTWRITEBYTECODE=1 HOME=/tmp
USER 10001:10001
CMD ["uvicorn","app.main:app","--host","0.0.0.0","--no-access-log"]
