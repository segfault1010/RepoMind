#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
grep -q 'GitHub workspace' frontend/out/index.html
target=.local/pages-release
mkdir -p "$target"
if [[ -e "$target/index.html" ]]; then
  mv "$target" "$(mktemp -d .local/previous-pages.XXXXXXXX)/build"
fi
cp -R frontend/out/. "$target/"
cp cloud/pages/_worker.js cloud/pages/_headers "$target/"
node cloud/guest-build.mjs "$target/examples"
