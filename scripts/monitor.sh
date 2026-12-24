#!/usr/bin/env bash
# Run both collectors on loopback and isolate all state from system services.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${GRAFANA_HOME:=/usr/share/grafana}"
export GF_PATHS_PROVISIONING="$PWD/monitoring/provisioning"
export REPOMIND_DASHBOARDS="$PWD/monitoring/dashboards"
state="${REPOMIND_MONITOR_DIR:-$PWD/.local/monitoring}"
export GF_PATHS_DATA="$state/grafana"
export GF_PATHS_LOGS="$GF_PATHS_DATA/logs" GF_PATHS_PLUGINS="$GF_PATHS_DATA/plugins"
export GF_SERVER_HTTP_ADDR=127.0.0.1 GF_SERVER_HTTP_PORT=3001
export GF_ANALYTICS_REPORTING_ENABLED=false GF_PLUGINS_PREINSTALL_DISABLED=true
mkdir -p "$GF_PATHS_DATA"
prometheus --config.file=monitoring/prometheus.yml --storage.tsdb.path="$state/prometheus" \
  --web.listen-address=127.0.0.1:9090 &
prom=$!
grafana server --homepath "$GRAFANA_HOME" &
graf=$!
trap 'kill "$prom" "$graf" 2>/dev/null || true; wait' EXIT
wait -n "$prom" "$graf"
