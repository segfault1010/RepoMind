#!/usr/bin/env bash
# Fetch immutable experiment inputs only. Never install or execute package code.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .local/embedding-lab
cd .local/embedding-lab

fetch() (
  file=$1
  sha=$2
  url=$3
  if [[ ! -f "$file" ]]; then
    tmp=$(mktemp .download.XXXXXXXX)
    trap 'rm -f "$tmp"' EXIT
    curl -fsSL --retry 3 "$url" -o "$tmp"
    echo "$sha  $tmp" | sha256sum -c -
    mv "$tmp" "$file"
  fi
  echo "$sha  $file" | sha256sum -c -
)

fetch httpx-0.28.1-py3-none-any.whl d909fcccc110f8c7faf814ca82a9a4d816bc5a6dbfea25d6591d6985b8ba59ad https://files.pythonhosted.org/packages/2a/39/e50c7c3a983047577ee07d2a9e53faf5a69493943ec3f6a384bdc792deb2/httpx-0.28.1-py3-none-any.whl
fetch rich-14.0.0-py3-none-any.whl 1c9491e1951aac09caffd42f448ee3d04e58923ffe14993f6e83068dc395d7e0 https://files.pythonhosted.org/packages/0d/9b/63f4c7ebc259242c89b3acafdb37b41d1185c07ff0011164674e9076b491/rich-14.0.0-py3-none-any.whl
fetch werkzeug-3.1.3-py3-none-any.whl 54b78bf3716d19a65be4fceccc0d1d7b89e608834989dfae50ea87564639213e https://files.pythonhosted.org/packages/52/24/ab44c871b0f07f491e5d2ad12c9bd7358e527510618cb1b803a88e986db1/werkzeug-3.1.3-py3-none-any.whl
fetch starlette-0.46.2-py3-none-any.whl 595633ce89f8ffa71a015caed34a5b2dc1c0cdb3f0f1fbd1e69339cf2abeec35 https://files.pythonhosted.org/packages/8b/0c/9d30a4ebeb6db2b25a841afbb80f6ef9a854fc3b41be131d249a977b4959/starlette-0.46.2-py3-none-any.whl
fetch jinja2-3.1.6-py3-none-any.whl 85ece4451f492d0c13c5dd7c13a64681a86afae63a5f347908daf103ce6d2f67 https://files.pythonhosted.org/packages/62/a1/3d680cbfd5f4b8f15abc1d571870c5fc3e594bb582bc3b64ea099db13e56/jinja2-3.1.6-py3-none-any.whl
model=https://huggingface.co/jinaai/jina-embeddings-v2-base-code/resolve/516f4baf13dec4ddddda8631e019b5737c8bc250
fetch tokenizer.json b01c78a902aa4facb2f47f95449f48e2f7bbfea5d2472ee2f6ce92323c6f86e5 "$model/tokenizer.json"
fetch code.onnx ed45870251c9f0cf656e78aab0d37a23489066df8a222bb1c8caf8a45f2cb16d "$model/onnx/model_quantized.onnx"
