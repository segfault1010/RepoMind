#!/usr/bin/env bash
# Verify pinned data files before installing them locally.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .local
revision=5c38ec7c405ec4b44b94cc5a9bb96e735b38267a
download() (
  target=$1
  digest=$2
  artifact=$3
  if [[ ! -f "$target" ]]; then
    temp=$(mktemp .local/bge.XXXXXXXX)
    trap 'rm -f "$temp"' EXIT
    curl -fLsS --retry 3 "https://huggingface.co/BAAI/bge-small-en-v1.5/resolve/$revision/$artifact" -o "$temp"
    echo "$digest  $temp" | sha256sum -c -
    mv "$temp" "$target"
  fi
  echo "$digest  $target" | sha256sum -c -
)
download .local/bge-tokenizer.json d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66 tokenizer.json
if [[ ${1:-} == --model ]]; then
  download .local/bge.onnx 828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35 onnx/model.onnx
fi
