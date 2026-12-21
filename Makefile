export PATH := $(CURDIR)/.local/usr/bin:$(HOME)/.local/share/mise/installs/node/$(shell cat .node-version)/bin:$(PATH)

.PHONY: embed encoder tokenizer parse e2e worker migrate integration setup infra native native-install native-stop ollama model dev test build smoke
setup: encoder
	bash scripts/env.sh
	cd backend && uv sync --locked
	cd frontend && npm ci

encoder:
	bash scripts/tokenizer.sh --model

embed: encoder
	cd backend && uv run --locked python -m app.embeddings

tokenizer:
	bash scripts/tokenizer.sh

parse: tokenizer
	cd backend && uv run --locked python -m app.backfill

migrate:
	cd backend && uv run --locked alembic upgrade head

integration: encoder
	cd backend && uv run --locked python -m pytest -q --integration

infra:
	docker compose up -d --wait

native-install:
	bash scripts/install-native.sh

native:
	bash scripts/native.sh

native-stop:
	bash scripts/native.sh stop

ollama:
	ollama serve

model:
	ollama pull qwen2.5-coder:3b

e2e:
	cd frontend && npm run test:e2e

worker: encoder
	cd backend && uv run --locked python -m app.worker

dev: encoder
	bash scripts/dev.sh

test: encoder
	cd backend && uv run --locked ruff check && uv run --locked ruff format --check && uv run --locked python -m pytest -q
	cd frontend && npm test && npm run lint && npx --no-install prettier --check src

build:
	cd frontend && npm run build

smoke:
	bash scripts/smoke.sh

.PHONY: benchmark
benchmark: encoder
	cd backend && uv run --locked python benchmark.py

.PHONY: benchmark-sync
benchmark-sync: encoder
	cd backend && uv run --locked python sync_benchmark.py
