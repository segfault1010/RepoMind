#!/usr/bin/env bash
set -eu
(cd backend && exec uv run --locked uvicorn app.main:app --reload --host 127.0.0.1) &
api=$!
(cd frontend && exec node_modules/.bin/next dev -H 127.0.0.1) &
web=$!
trap 'kill "$web" "$api" 2>/dev/null || true' EXIT
wait -n "$web" "$api"
