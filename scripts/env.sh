#!/usr/bin/env bash
set -eu
if [[ ! -e .env ]]; then
  umask 077
  password=$(openssl rand -hex 24)
  sed "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$password/;s/CHANGE_ME/$password/" .env.example > .env
fi
