#!/usr/bin/env bash
# Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth).
#
# Exports the karaoke separation model: the vocals specialist of HT-Demucs
# fine-tuned (Meta's Demucs v4, MIT), as ONNX. The server runs it with
# onnxruntime-node (CPU or CUDA EP) for vocal separation.
#
#   KARAOKE_EXPORT_WORK_DIR=<scratch directory> \
#     KARAOKE_MODEL_DIR=<model directory> \
#     scripts/export-karaoke-model.sh [<model directory>]
#
# The output directory comes from the optional positional argument or
# $KARAOKE_MODEL_DIR and receives htdemucs-ft-vocals.onnx.
# KARAOKE_EXPORT_WORK_DIR is required: it holds the Python 3.12 venv, the
# downloaded weights and every cache (uv, pip, torch, XDG, Hugging Face, tmp),
# so nothing large is written to the repository or the home directory.
#
# PyTorch and Demucs are only needed for this one-time export, so CPU torch
# wheels are installed into the scratch venv and are not project dependencies.
# Set KARAOKE_MODEL_SHA256 to require an exact SHA-256 match before installing.
# See scripts/karaoke/README.md.
set -euo pipefail

name=htdemucs-ft-vocals.onnx
upstream_sha256=c0c8b7e5062d0499a66fc7775836a8a29a7109ea04f5980a03bce683a7adaafb
expected_bytes=174264961
required_sha256="${KARAOKE_MODEL_SHA256:-}"

usage() {
  echo "Usage: KARAOKE_EXPORT_WORK_DIR=<scratch directory> KARAOKE_MODEL_DIR=<model directory> $0 [<model directory>]" >&2
}

fail() {
  echo "$0: $*" >&2
  exit 2
}

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ $# -gt 1 ]]; then
  usage
  fail "expected at most one argument, the model directory"
fi
models_dir="${1:-${KARAOKE_MODEL_DIR:-}}"
if [[ -z "$models_dir" ]]; then
  usage
  fail "no model directory: pass it as the argument or set KARAOKE_MODEL_DIR"
fi

work="${KARAOKE_EXPORT_WORK_DIR:-}"
if [[ -z "$work" ]]; then
  usage
  fail "KARAOKE_EXPORT_WORK_DIR is not set. Set it to a scratch directory with a few GB free:
the Python environment, downloaded weights and all caches (uv, pip, torch, XDG, Hugging Face)
go there, never to the repository or the home directory. For example:
  KARAOKE_EXPORT_WORK_DIR=/path/to/export-work KARAOKE_MODEL_DIR=/path/to/models $0"
fi

uv="${UV:-uv}"
if ! command -v "$uv" >/dev/null; then
  fail "uv ($uv) was not found: install it (https://docs.astral.sh/uv/) or set UV to its path"
fi

sha256_of() {
  if command -v sha256sum >/dev/null; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

bytes_of() {
  if command -v stat >/dev/null; then
    stat -c %s "$1" 2>/dev/null || stat -f %z "$1"
  else
    wc -c <"$1" | tr -d ' '
  fi
}

model="$models_dir/$name"
if [[ -f "$model" ]]; then
  existing_bytes="$(bytes_of "$model")"
  existing_sha256="$(sha256_of "$model")"
  check_sha256="${required_sha256:-$upstream_sha256}"
  if [[ "$existing_bytes" == "$expected_bytes" && "$existing_sha256" == "$check_sha256" ]]; then
    echo "The karaoke model is already at $model (bytes=$existing_bytes, sha256=$existing_sha256)."
    exit 0
  fi
fi

# Every download, venv, cache and temp file lives under the work directory.
mkdir -p "$work"
venv="$work/venv"
export UV_CACHE_DIR="$work/uv-cache"
export UV_PYTHON_INSTALL_DIR="$work/uv-python"
export PIP_CACHE_DIR="$work/pip-cache"
export TORCH_HOME="$work/torch"
export XDG_CACHE_HOME="$work/xdg-cache"
export HF_HOME="$work/huggingface"
export TMPDIR="$work/tmp"
mkdir -p "$UV_CACHE_DIR" "$UV_PYTHON_INSTALL_DIR" "$PIP_CACHE_DIR" "$TORCH_HOME" "$XDG_CACHE_HOME" "$HF_HOME" "$TMPDIR"

if [[ ! -x "$venv/bin/python" ]]; then
  "$uv" venv --quiet --python 3.12 "$venv"
fi
"$uv" pip install --quiet --python "$venv/bin/python" --torch-backend cpu \
  torch==2.15.0 torchaudio==2.11.1 demucs==4.1.0 einops==0.8.2 \
  onnx==1.23.2 onnxscript==0.7.2 onnxruntime==1.32.0 numpy==2.5.5

tmp_out="$work/$name.tmp.$$"
stage=""
cleanup() {
  rm -f "$tmp_out" ${stage:+"$stage"}
}
trap cleanup EXIT

"$venv/bin/python" -I "$repo/scripts/karaoke/export.py" "$tmp_out"

actual_sha256="$(sha256_of "$tmp_out")"
actual_bytes="$(bytes_of "$tmp_out")"

if [[ "$actual_bytes" != "$expected_bytes" ]]; then
  echo "The export size does not match the expected model size." >&2
  echo "  bytes:  expected $expected_bytes" >&2
  echo "          actual   $actual_bytes" >&2
  echo "  sha256: $actual_sha256" >&2
  exit 1
fi

if [[ -n "$required_sha256" && "$actual_sha256" != "$required_sha256" ]]; then
  echo "The export does not match KARAOKE_MODEL_SHA256." >&2
  echo "  sha256: expected $required_sha256" >&2
  echo "          actual   $actual_sha256" >&2
  echo "  bytes:  $actual_bytes" >&2
  exit 1
fi

if [[ -z "$required_sha256" && "$actual_sha256" != "$upstream_sha256" ]]; then
  echo "Note: exported SHA-256 differs from the upstream joshborseth/music reference hash:" >&2
  echo "  upstream sha256: $upstream_sha256" >&2
  echo "  actual   sha256: $actual_sha256" >&2
  echo "  bytes:           $actual_bytes (matches $expected_bytes)" >&2
  echo "PyTorch and ONNX Runtime numerical checks passed; CPU SIMD/libm differences in" >&2
  echo "constant-folded positional embeddings can vary the hash across CPUs. Installing." >&2
fi

mkdir -p "$models_dir"
stage="$models_dir/.$name.tmp.$$"
mv "$tmp_out" "$stage"
mv "$stage" "$model"

echo "Exported the karaoke model to $model."
echo "  bytes:  $actual_bytes"
echo "  sha256: $actual_sha256"
echo "The Python environment and caches are in $work ($(du -sh "$work" | cut -f1)); delete it if you do not need them."
