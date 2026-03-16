#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LLAMA_CPP_DIR="${SMOLBRO_LLAMA_CPP_DIR:-$ROOT_DIR/.tools/llama.cpp}"
LLAMA_CPP_REPO="${SMOLBRO_LLAMA_CPP_REPO:-https://github.com/ggml-org/llama.cpp.git}"
LLAMA_CPP_REF="${SMOLBRO_LLAMA_CPP_REF:-}"
BUILD_DIR="$LLAMA_CPP_DIR/build"
BUILD_JOBS="${SMOLBRO_LLAMA_CPP_BUILD_JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"

if ! command -v git >/dev/null 2>&1; then
  echo "git is required to install llama.cpp" >&2
  exit 1
fi

if ! command -v cmake >/dev/null 2>&1; then
  echo "cmake is required to build llama.cpp" >&2
  exit 1
fi

if [[ ! -d "$LLAMA_CPP_DIR/.git" ]]; then
  mkdir -p "$(dirname "$LLAMA_CPP_DIR")"

  if [[ -n "$LLAMA_CPP_REF" ]]; then
    git clone --depth 1 --branch "$LLAMA_CPP_REF" "$LLAMA_CPP_REPO" "$LLAMA_CPP_DIR"
  else
    git clone --depth 1 "$LLAMA_CPP_REPO" "$LLAMA_CPP_DIR"
  fi
elif [[ -n "$LLAMA_CPP_REF" ]]; then
  CURRENT_REF="$(git -C "$LLAMA_CPP_DIR" rev-parse HEAD 2>/dev/null || true)"

  if [[ "$CURRENT_REF" != "$LLAMA_CPP_REF" ]]; then
    git -C "$LLAMA_CPP_DIR" fetch --depth 1 origin "$LLAMA_CPP_REF"
    git -C "$LLAMA_CPP_DIR" checkout --detach FETCH_HEAD
  fi
fi

EXTRA_CMAKE_ARGS=()

if [[ -n "${SMOLBRO_LLAMA_CPP_CMAKE_ARGS:-}" ]]; then
  read -r -a EXTRA_CMAKE_ARGS <<< "${SMOLBRO_LLAMA_CPP_CMAKE_ARGS}"
fi

cmake -S "$LLAMA_CPP_DIR" -B "$BUILD_DIR" -DCMAKE_BUILD_TYPE=Release "${EXTRA_CMAKE_ARGS[@]}"
cmake --build "$BUILD_DIR" --config Release --target llama-server -j "$BUILD_JOBS"
