#!/usr/bin/env bash
set -euo pipefail
curl -fsS http://127.0.0.1:3000/ | grep -q 'RepoMind'
for url in 8000/health 3000/api/health; do
  curl -fsS "http://127.0.0.1:$url" | python3 -c 'import sys,json; assert json.load(sys.stdin)["status"]=="ok"'
done
echo "Frontend, API and proxy OK"
curl -fsS http://127.0.0.1:8000/ready; echo
if [[ -f .local/pgdata/PG_VERSION ]]; then
  export PGPASSWORD="$(sed -n 's/^POSTGRES_PASSWORD=//p' .env)"
  psql -h 127.0.0.1 -U repomind -Atc "select '[1]'::vector <-> '[1]'::vector" | grep -x 0
  .local/redis-7.4.2/src/redis-cli ping | grep -x PONG
else
  docker compose exec -T postgres psql -U repomind -Atc "select '[1]'::vector <-> '[1]'::vector" | grep -x 0
  docker compose exec -T redis redis-cli ping | grep -x PONG
fi
curl -fsS --max-time 180 http://127.0.0.1:11434/api/generate -d '{
  "model":"qwen2.5-coder:3b","prompt":"Reply with just the word READY","stream":false,
  "options":{"num_predict":16,"temperature":0}
}' | python3 -c 'import json,sys; r=json.load(sys.stdin); assert r["done"] and r["response"].strip(); print(r["model"],r["response"])'
