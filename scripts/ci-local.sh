#!/usr/bin/env bash
# Exercise production servers on a fresh database and dedicated Redis instance.
set -euo pipefail
mkdir -p .local
(cd backend && exec .venv/bin/uvicorn app.main:app --host 127.0.0.1) >.local/api.log 2>&1 &
api=$!
(cd backend && exec .venv/bin/python -m app.worker) >.local/worker.log 2>&1 &
worker=$!
(cd frontend && exec node_modules/.bin/next start -H 127.0.0.1) >.local/web.log 2>&1 &
web=$!
cleanup() {
  kill "$web" "$api" "$worker" 2>/dev/null || true
  wait "$web" "$api" "$worker" 2>/dev/null || true
}
trap cleanup EXIT
servers_running() {
  kill -0 "$web" && kill -0 "$api" && kill -0 "$worker"
}
for attempt in {1..60}; do
  if ! servers_running 2>/dev/null; then
    tail -n 20 .local/{api,worker,web}.log
    exit 1
  fi
  if curl -fs http://127.0.0.1:8000/ready >/dev/null &&
     curl -fs http://127.0.0.1:3000/api/health >/dev/null &&
     grep -q 'Listening on repomind-imports' .local/worker.log; then
    break
  fi
  sleep 1
done
grep -q 'Listening on repomind-imports' .local/worker.log
curl -fsS http://127.0.0.1:8000/ready
curl -fsS http://127.0.0.1:3000/api/health
curl -fsS http://127.0.0.1:3000/api/v1/repos | python3 -c 'import sys,json; assert isinstance(json.load(sys.stdin),list)'
make e2e
if [[ ${REPOMIND_LIVE_IMPORT:-0} == 1 ]]; then
  (cd frontend && node scripts/check-import.mjs)
fi
servers_running
