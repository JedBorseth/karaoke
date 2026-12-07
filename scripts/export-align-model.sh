#!/usr/bin/env bash
#
# Exports the lyrics alignment model: wav2vec 2.0 "large" fine-tuned for
# English speech recognition on LibriSpeech 960 h (Meta's fairseq weights,
# MIT, from torchaudio's WAV2VEC2_ASR_LARGE_960H bundle), as ONNX. The
# separation runner runs it with onnxruntime-node (CPU or CUDA EP) on the
# separated vocals, and the server lines each song's lyrics up with it.
#
#   KARAOKE_EXPORT_WORK_DIR=<scratch directory> \
#     KARAOKE_MODEL_DIR=<model directory> \
#     scripts/export-align-model.sh [<model directory>]
#
# The output directory comes from the optional positional argument or
# $KARAOKE_MODEL_DIR and receives wav2vec2-large-960h-letters.onnx (1.3 GB).
# KARAOKE_EXPORT_WORK_DIR is required: it holds the Python 3.12 venv, the
# downloaded weights and every cache, so nothing large is written to the
# repository or the home directory. It can be the same directory as
# export-karaoke-model.sh's.
#
# PyTorch is only needed for this one-time export, so CPU torch wheels are
# installed into the scratch venv and are not project dependencies. Set
# KARAOKE_ALIGN_MODEL_SHA256 to require an exact SHA-256 match before
# installing. See scripts/karaoke/README.md.
set -euo pipefail

name=wav2vec2-large-960h-letters.onnx
expected_bytes=1262314070
required_sha256="${KARAOKE_ALIGN_MODEL_SHA256:-}"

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
  if [[ "$existing_bytes" == "$expected_bytes" && ( -z "$required_sha256" || "$existing_sha256" == "$required_sha256" ) ]]; then
    echo "The alignment model is already at $model (bytes=$existing_bytes, sha256=$existing_sha256)."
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
  torch==2.15.0 torchaudio==2.11.1 \
  onnx==1.23.2 onnxscript==0.7.2 onnxruntime==1.32.0 numpy==2.5.5

tmp_out="$work/$name.tmp.$$"
stage=""
cleanup() {
  rm -f "$tmp_out" ${stage:+"$stage"}
}
trap cleanup EXIT

"$venv/bin/python" -I "$repo/scripts/karaoke/export_align.py" "$tmp_out"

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
  echo "The export does not match KARAOKE_ALIGN_MODEL_SHA256." >&2
  echo "  sha256: expected $required_sha256" >&2
  echo "          actual   $actual_sha256" >&2
  echo "  bytes:  $actual_bytes" >&2
  exit 1
fi

mkdir -p "$models_dir"
stage="$models_dir/.$name.tmp.$$"
mv "$tmp_out" "$stage"
mv "$stage" "$model"

echo "Exported the alignment model to $model."
echo "  bytes:  $actual_bytes"
echo "  sha256: $actual_sha256"
echo "The Python environment and caches are in $work ($(du -sh "$work" | cut -f1)); delete it if you do not need them."
