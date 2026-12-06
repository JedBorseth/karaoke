#!/usr/bin/env bash
# Installs what the server needs to separate vocals on an NVIDIA GPU, without
# root and without a system CUDA toolkit:
#
# - the CUDA 12 runtime libraries ONNX Runtime's CUDA execution provider loads
#   (cudart, cuBLAS, cuFFT, cuRAND and cuDNN 9), as NVIDIA's pip wheels, into
#   <directory>/nvidia/<library>/lib;
# - onnxruntime-node's CUDA execution provider itself, if `pnpm install` skipped
#   it (ONNXRUNTIME_NODE_INSTALL=skip).
#
#   scripts/install-karaoke-cuda.sh <directory>
#
# Then start the server with KARAOKE_CUDA_DIR=<directory>; it hands the
# libraries to the separation process (LD_LIBRARY_PATH), never to itself.
# Needs uv (https://docs.astral.sh/uv/) and an NVIDIA driver for CUDA 12
# (525 or newer). About 2.5 GB. cuDNN 9.10 is the newest that still runs on
# Pascal GPUs (GTX 10-series); Turing and newer work too.
set -euo pipefail

usage() {
  echo "Usage: $0 <directory>" >&2
}

if [[ $# -ne 1 || -z "$1" ]]; then
  usage
  exit 2
fi
target="$1"

uv="${UV:-uv}"
if ! command -v "$uv" >/dev/null; then
  echo "$0: uv ($uv) was not found: install it (https://docs.astral.sh/uv/) or set UV to its path" >&2
  exit 2
fi

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

mkdir -p "$target"
# Downloads are cached beside the libraries, not in the home directory, and
# dropped once installed.
export UV_CACHE_DIR="$target/.uv-cache"
trap 'rm -rf "$UV_CACHE_DIR"' EXIT

"$uv" pip install --quiet --target "$target" \
  --python-platform x86_64-manylinux_2_28 --python-version 3.12 \
  nvidia-cuda-runtime-cu12==12.9.79 \
  nvidia-cublas-cu12==12.9.3.13 \
  nvidia-cufft-cu12==11.4.1.4 \
  nvidia-curand-cu12==10.3.10.19 \
  nvidia-cudnn-cu12==9.10.2.21

# onnxruntime-node downloads its CUDA execution provider when it installs,
# unless that was skipped. Fetch it now if it is missing.
ort="$(cd "$repo/apps/server" && node -p 'require("node:path").dirname(require.resolve("onnxruntime-node/package.json"))')"
if [[ ! -f "$ort/bin/napi-v6/linux/x64/libonnxruntime_providers_cuda.so" ]]; then
  echo "Downloading onnxruntime-node's CUDA execution provider..."
  (cd "$ort" && node script/install.js --onnxruntime-node-install=cuda12)
fi

echo "Installed the CUDA libraries in $target ($(du -sh "$target" | cut -f1))."
echo "Start the server with KARAOKE_CUDA_DIR=$target"
