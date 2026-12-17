export PATH := $(CURDIR)/.local/usr/bin:$(HOME)/.local/share/mise/installs/node/$(shell cat .node-version)/bin:$(PATH)

.PHONY: migrate integration setup infra native native-install native-stop ollama model dev test build smoke
setup:
	bash scripts/env.sh
	cd backend && uv sync --locked
	cd frontend && npm ci

migrate:
	cd backend && uv run --locked alembic upgrade head

integration:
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

dev:
	bash scripts/dev.sh

test:
	cd backend && uv run --locked ruff check && uv run --locked ruff format --check && uv run --locked python -m pytest -q
	cd frontend && npm run lint && npx --no-install prettier --check src

build:
	cd frontend && npm run build

smoke:
	bash scripts/smoke.sh
