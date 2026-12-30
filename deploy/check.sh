#!/usr/bin/env bash
# Run only on a disposable CI runner. Never use live GitHub credentials.
set -euo pipefail
cd "$(dirname "$0")"
export WORKSPACE_HOST=localhost GITHUB_APP_CLIENT_ID=ci-app GITHUB_APP_SLUG=ci-app
POSTGRES_PASSWORD=$(openssl rand -hex 32)
GITHUB_APP_CLIENT_SECRET=$(openssl rand -hex 32)
GITHUB_WEBHOOK_SECRET=$(openssl rand -hex 32)
SESSION_ENCRYPTION_KEY=$(openssl rand -base64 32 | tr '+/' '-_')
export POSTGRES_PASSWORD GITHUB_APP_CLIENT_SECRET GITHUB_WEBHOOK_SECRET SESSION_ENCRYPTION_KEY
stack=(docker compose -p "repomind-test-$$" -f compose.yaml -f compose.ci.yaml)
if GITHUB_APP_CLIENT_SECRET='' "${stack[@]}" config --quiet 2>/dev/null; then
  echo "Missing GitHub credentials should stop deployment" >&2
  exit 1
fi
"${stack[@]}" config --quiet
if [[ ${1:-} == --config-only ]]; then exit 0; fi
trap '"${stack[@]}" down -v' EXIT
"${stack[@]}" build api web
"${stack[@]}" up -d --wait gateway worker
"${stack[@]}" exec -T api python -c 'from app.embeddings import encode; assert encode(["test"]).shape == (1,384)'
"${stack[@]}" exec -T api python -c 'from app.worker import worker; assert worker().all(connection=worker().connection)'
# Caddy issues a local certificate for localhost. Trust only this test CA.
tmp=$(mktemp -d)
"${stack[@]}" cp gateway:/data/caddy/pki/authorities/local/root.crt "$tmp/root.crt"
# Route the connection to Docker's port while keeping TLS, Host and OAuth on localhost.
gateway=$("${stack[@]}" port gateway 443)
[[ "$gateway" =~ ^127\.0\.0\.1:[0-9]+$ ]]
request=(curl --connect-to "localhost:443:$gateway" --cacert "$tmp/root.crt" -sS --retry 5 --retry-connrefused)
"${request[@]}" -f https://localhost/ -o "$tmp/index"
grep -q RepoMind "$tmp/index"
"${request[@]}" -f https://localhost/api/v1/auth/session | python3 -c 'import json,sys; s=json.load(sys.stdin); assert s["enabled"] and s["login"] is None'
test "$("${request[@]}" -o /dev/null -w '%{http_code}' https://localhost/api/v1/repos)" = 401
"${request[@]}" -f -D "$tmp/headers" https://localhost/api/v1/auth/login -o /dev/null
grep -Eiq '^location: https://github.com/login/oauth/authorize\?.*redirect_uri=https%3A%2F%2Flocalhost%2Fapi%2Fv1%2Fauth%2Fcallback' "$tmp/headers"
grep -Eiq '^set-cookie: repomind_state=.*HttpOnly.*Secure' "$tmp/headers"
echo "Production HTTPS, mandatory sign-in, GitHub redirect, database, worker and encoder passed"
