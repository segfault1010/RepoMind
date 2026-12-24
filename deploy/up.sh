#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
[[ -f .env && $(stat -c %a .env) == 600 ]] || {
  echo "Register the GitHub App first and protect deploy/.env with mode 600." >&2
  exit 1
}
stack=(docker compose --env-file .env -f compose.yaml)
"${stack[@]}" config --quiet
"${stack[@]}" build api web
"${stack[@]}" up -d --wait postgres redis ollama
"${stack[@]}" exec -T ollama ollama pull qwen2.5-coder:3b
"${stack[@]}" up -d --wait
host=$(sed -n 's/^WORKSPACE_HOST=//p' .env)
curl --retry 15 --retry-delay 4 --retry-all-errors -fsS "https://$host/api/v1/auth/session" |
  python3 -c 'import json,sys; assert json.load(sys.stdin)["enabled"] is True'
echo "GitHub sign-in enabled at https://$host/"
