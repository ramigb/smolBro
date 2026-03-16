#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODELS_DIR="${SMOLBRO_LOCAL_MODELS_DIR:-$ROOT_DIR/.models}"
HF_TOKEN="${SMOLBRO_HUGGING_FACE_TOKEN:-}"

download_model() {
  local repo="$1"
  local file="$2"
  local target_dir="$MODELS_DIR/${repo//\//--}"
  local target_path="$target_dir/$file"
  local temp_path="${target_path}.part"
  local url="https://huggingface.co/${repo}/resolve/main/${file}?download=true"

  if [[ -f "$target_path" ]]; then
    echo "Model already present: $target_path" >&2
    return 0
  fi

  mkdir -p "$target_dir"

  if [[ -n "$HF_TOKEN" ]]; then
    curl -fL --progress-bar -H "authorization: Bearer $HF_TOKEN" -o "$temp_path" "$url"
  else
    curl -fL --progress-bar -o "$temp_path" "$url"
  fi

  mv "$temp_path" "$target_path"
}

download_model "Qwen/Qwen3-0.6B-GGUF" "Qwen3-0.6B-Q8_0.gguf"
download_model "Qwen/Qwen3-1.7B-GGUF" "Qwen3-1.7B-Q8_0.gguf"
