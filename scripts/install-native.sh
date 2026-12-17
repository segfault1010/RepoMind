#!/usr/bin/env bash
# Optional, unprivileged setup for Arch-based Linux.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .local
cd .local
for pkg in postgresql-libs postgresql pgvector ollama; do
  read -r checksum url < <(pacman -Sp --print-format '%n %h %l' "$pkg" | awk -v pkg="$pkg" '$1==pkg {print $2,$3}')
  if [[ ! -f "$pkg.zst" ]]; then curl -fLsS "$url" -o "$pkg.zst"; fi
  echo "$checksum  $pkg.zst" | sha256sum -c -
  tar xf "$pkg.zst" usr
done
if [[ ! -f redis.tar.gz ]]; then
  curl -fLsS https://download.redis.io/releases/redis-7.4.2.tar.gz -o redis.tar.gz
fi
echo '4ddebbf09061cbb589011786febdb34f29767dd7f89dbe712d2b68e808af6a1f  redis.tar.gz' | sha256sum -c -
tar xf redis.tar.gz
make -C redis-7.4.2 -j4 MALLOC=libc BUILD_TLS=no redis-server
make -C redis-7.4.2 -j4 MALLOC=libc BUILD_TLS=no redis-cli
