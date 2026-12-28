export PATH := $(CURDIR)/.local/usr/bin:$(HOME)/.local/share/mise/installs/node/$(shell cat .node-version)/bin:$(PATH)

.PHONY: embed encoder tokenizer parse e2e worker migrate integration setup infra native native-install native-stop ollama model dev test build smoke
setup: encoder
	bash scripts/env.sh
	cd backend && uv sync --locked
	cd frontend && SHARP_IGNORE_GLOBAL_LIBVIPS=1 ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci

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
	cd frontend && npm test && npm run lint && npx --no-install eslint demo/app demo/runtime scripts/*.mjs && npx --no-install prettier --check src tests demo/app demo/runtime scripts/*.mjs ../public-worker/src/*.mjs ../public-worker/tests/*.mjs

.PHONY: local-build export deploy worker-build
build: local-build worker-build

export: public-export

worker-build: public-build
	cd frontend && npx --no-install wrangler deploy --dry-run --config ../public-worker/wrangler.jsonc --outdir ../.local/preview

deploy: cloud-test cloud-build
	cd frontend && npx --no-install wrangler deploy --config ../cloud/wrangler.jsonc
	cd cloud/pages && ../../frontend/node_modules/.bin/wrangler pages deploy --project-name getrepomind --branch main

local-build:
	cd frontend && npm run build

smoke:
	bash scripts/smoke.sh

.PHONY: benchmark
benchmark: encoder
	cd backend && uv run --locked python benchmark.py

.PHONY: benchmark-sync
benchmark-sync: encoder
	cd backend && uv run --locked python sync_benchmark.py

.PHONY: public-export public-build public-test
public-export: encoder
	cd backend && uv run --locked python public_export.py

public-build: export
	cd frontend && node scripts/public.mjs && cd demo && ../node_modules/.bin/next build --webpack

public-test:
	node --test public-worker/tests/*.test.mjs
	cd frontend && npx --no-install eslint demo/app demo/runtime scripts/*public.mjs && node scripts/validate-public.mjs && node scripts/check-public.mjs

.PHONY: coverage profile ci-local preview
coverage: encoder
	cd backend && uv run --locked coverage run --source=app -m pytest -q --integration && uv run --locked coverage report --show-missing --fail-under=80

profile: encoder
	cd backend && uv run --locked python profile_retrieval.py
	cd frontend && node scripts/profile-browser.mjs
	$(MAKE) benchmark-sync

ci-local:
	bash scripts/ci-local.sh

preview: worker-build
	$(MAKE) public-test

.PHONY: benchmark-graph
benchmark-graph: encoder
	cd backend && uv run --locked python graph_benchmark.py

.PHONY: train-embeddings benchmark-embeddings
train-embeddings:
	bash scripts/embedding-lab.sh
	cd backend && OPENBLAS_NUM_THREADS=1 uv run --locked python embedding_lab.py

benchmark-embeddings: encoder train-embeddings
	cd backend && OPENBLAS_NUM_THREADS=1 uv run --locked python embedding_eval.py

.PHONY: benchmark-workers
benchmark-workers: encoder
	cd backend && PATH="$(CURDIR)/.local/redis-7.4.2/src:$$PATH" uv run --locked python worker_benchmark.py

.PHONY: monitor
monitor:
	bash scripts/monitor.sh

.PHONY: cloud-build cloud-test
cloud-build:
	@test -f frontend/demo/public/public-data/repositories.json || $(MAKE) public-export
	cd frontend && NEXT_PUBLIC_APP_MODE=cloud npm run build
	bash cloud/pages/build.sh
	cd frontend && npx --no-install wrangler deploy --dry-run --config ../cloud/wrangler.jsonc --outdir ../.local/cloud/dry

cloud-test:
	node --test cloud/*.test.mjs
	cd frontend && npx --no-install prettier --check ../cloud/*.mjs
