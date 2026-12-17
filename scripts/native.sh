#!/usr/bin/env bash
# Project-local alternative for machines without Docker socket access.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$PWD/.local/usr/bin:$PWD/.local/redis-7.4.2/src:$PATH"
export PGDATA="$PWD/.local/pgdata"
export PGHOST=127.0.0.1 PGUSER=repomind
export PGPASSWORD="$(sed -n 's/^POSTGRES_PASSWORD=//p' .env)"
if [[ ${1:-} == stop ]]; then
  if [[ -s .local/redis.pid ]] && redis-cli --raw info server | tr -d '\r' | grep -Fx "process_id:$(cat .local/redis.pid)"; then
    redis-cli shutdown
  fi
  pg_ctl stop
  exit
fi
if [[ ! -f "$PGDATA/PG_VERSION" ]]; then
  initdb --username=repomind --auth=scram-sha-256 --pwfile=<(printf '%s\n' "$PGPASSWORD") --locale=C.UTF-8
fi
pg_ctl status >/dev/null || pg_ctl -l "$PWD/.local/postgres.log" -o "-k $PWD/.local -h 127.0.0.1" start
psql -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='repomind'" | grep -q 1 || createdb repomind
psql -v ON_ERROR_STOP=1 -f scripts/init.sql
psql -c "SELECT '[1,2]'::vector <-> '[1,2]'::vector AS distance"
if ! redis-cli ping 2>/dev/null | grep -qx PONG; then
  redis-server --bind 127.0.0.1 --daemonize yes --dir "$PWD/.local" --pidfile "$PWD/.local/redis.pid" --logfile "$PWD/.local/redis-server.log"
fi
for attempt in {1..30}; do
  if redis-cli ping 2>/dev/null | grep -qx PONG; then echo PONG; exit 0; fi
  sleep 0.1
done
echo "Redis unavailable" >&2
exit 1
