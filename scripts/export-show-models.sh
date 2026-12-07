#!/usr/bin/env bash
#
# Exports the two models the TV's show is worked out with, as ONNX:
#
# - htdemucs-stems.onnx: HT-Demucs (Meta's Demucs v4, MIT), every one of
#   its four stems (drums, bass, other, vocals);
# - beat-this-final0.onnx: Beat This! (CPJKU, MIT, the `final0`
#   checkpoint), which finds the beats and the downbeats.
#
# The server runs them with onnxruntime-node (CPU or CUDA EP) once a song's
# backing track is made.
#
#   KARAOKE_EXPORT_WORK_DIR=<scratch directory> \
#     KARAOKE_MODEL_DIR=<model directory> \
#     scripts/export-show-models.sh [<model directory>]
#
# The output directory comes from the optional positional argument or
# $KARAOKE_MODEL_DIR. KARAOKE_EXPORT_WORK_DIR is required: it holds the
# Python 3.12 venv, the downloaded weights and every cache, so nothing large
# is written to the repository or the home directory. It can be the same
# directory as export-karaoke-model.sh's.
#
# PyTorch is only needed for this one-time export, so CPU torch wheels are
# installed into the scratch venv and are not project dependencies. See
# scripts/karaoke/README.md.
set -euo pipefail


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

# name, expected bytes, export command (after the python): one model a line.
models=(
  "htdemucs-stems.onnx 174265098 export.py --stems"
  "beat-this-final0.onnx 85176867 export_beats.py"
)

missing=()
for entry in "${models[@]}"; do
  read -r name expected_bytes _ <<<"$entry"
  if [[ -f "$models_dir/$name" && "$(bytes_of "$models_dir/$name")" == "$expected_bytes" ]]; then
    echo "$name is already at $models_dir/$name."
  else
    missing+=("$entry")
  fi
done
if [[ ${#missing[@]} -eq 0 ]]; then
  exit 0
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
  torch==2.15.0 torchaudio==2.11.1 demucs==4.1.0 einops==0.8.2 beat-this==1.1.0 \
  rotary-embedding-torch==0.9.2 soxr==1.2.0 \
  onnx==1.23.2 onnxscript==0.7.2 onnxruntime==1.32.0 numpy==2.5.5

tmp_out=""
stage=""
cleanup() {
  rm -f ${tmp_out:+"$tmp_out"} ${stage:+"$stage"}
}
trap cleanup EXIT

mkdir -p "$models_dir"
for entry in "${missing[@]}"; do
  read -r name expected_bytes script flags <<<"$entry"
  tmp_out="$work/$name.tmp.$$"
  # shellcheck disable=SC2086 # flags is a word list on purpose
  "$venv/bin/python" -I "$repo/scripts/karaoke/$script" $flags "$tmp_out"
  actual_bytes="$(bytes_of "$tmp_out")"
  actual_sha256="$(sha256_of "$tmp_out")"
  if [[ "$actual_bytes" != "$expected_bytes" ]]; then
    echo "The export of $name does not match the expected model size." >&2
    echo "  bytes:  expected $expected_bytes" >&2
    echo "          actual   $actual_bytes" >&2
    echo "  sha256: $actual_sha256" >&2
    exit 1
  fi
  stage="$models_dir/.$name.tmp.$$"
  mv "$tmp_out" "$stage"
  mv "$stage" "$models_dir/$name"
  tmp_out=""
  stage=""
  echo "Exported $name to $models_dir/$name."
  echo "  bytes:  $actual_bytes"
  echo "  sha256: $actual_sha256"
done
echo "The Python environment and caches are in $work ($(du -sh "$work" | cut -f1)); delete it if you do not need them."
