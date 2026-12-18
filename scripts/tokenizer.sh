#!/usr/bin/env bash
# Download the tokenizer only, never model code or weights.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .local
target=.local/bge-tokenizer.json
digest=d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66
revision=5c38ec7c405ec4b44b94cc5a9bb96e735b38267a
if [[ ! -f "$target" ]]; then
  temp=$(mktemp .local/tokenizer.XXXXXXXX)
  trap 'rm -f "$temp"' EXIT
  curl -fLsS --retry 3 "https://huggingface.co/BAAI/bge-small-en-v1.5/resolve/$revision/tokenizer.json" -o "$temp"
  echo "$digest  $temp" | sha256sum -c -
  mv "$temp" "$target"
fi
echo "$digest  $target" | sha256sum -c -
