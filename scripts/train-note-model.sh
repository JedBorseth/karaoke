#!/usr/bin/env bash
#
# Trains the note model (apps/server/models/notes-1.onnx) again from songs
# already prepared, and exports it. See scripts/notes/README.md for the whole
# path from hand-made charts to the model; this is its last two steps.
#
#   KARAOKE_EXPORT_WORK_DIR=<scratch directory> scripts/train-note-model.sh \
#     <data dir> <train dir> <bench data dir> <bench dir> [<run dir>]
#
# KARAOKE_EXPORT_WORK_DIR holds the Python 3.12 venv and every cache, as for
# the other models' exports (scripts/karaoke/README.md), so nothing large is
# written to the repository or the home directory. PyTorch is only needed
# here: CPU wheels are enough, if slow (40 epochs of 80 songs: about 90 minutes on 20 threads).
set -euo pipefail

fail() {
  echo "$0: $*" >&2
  exit 2
}

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[[ $# -ge 4 && $# -le 5 ]] || fail "usage: $0 <data dir> <train dir> <bench data dir> <bench dir> [<run dir>]"
work="${KARAOKE_EXPORT_WORK_DIR:-}"
[[ -n "$work" ]] || fail "KARAOKE_EXPORT_WORK_DIR is not set: a scratch directory for the venv and caches"
run="${5:-$work/note-model-run}"
uv="${UV:-uv}"

mkdir -p "$work"
export UV_CACHE_DIR="$work/uv-cache" XDG_CACHE_HOME="$work/xdg-cache" TMPDIR="$work/tmp"
mkdir -p "$TMPDIR"
venv="$work/notes-venv"
if [[ ! -x "$venv/bin/python" ]]; then
  "$uv" venv -p 3.12 "$venv"
  VIRTUAL_ENV="$venv" "$uv" pip install --torch-backend cpu \
    torch==2.15.0 numpy==2.5.5 onnx==1.23.2 onnxscript==0.7.2 onnxruntime==1.32.0
fi

cd "$repo/scripts/notes"
"$venv/bin/python" train.py --data "$1" --train "$2" --bench-data "$3" --bench "$4" --out "$run"
"$venv/bin/python" export.py "$run/model.pt" "$repo/apps/server/models/notes-1.onnx" \
  --fixture "$repo/apps/server/test/fixtures/noteModel.json"
