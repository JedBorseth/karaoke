# Karaoke separation model export

Exports the vocals specialist of Meta's fine-tuned Hybrid Transformer Demucs
(`htdemucs_ft`, Demucs v4, MIT license for both code and weights) to a single
ONNX model file (`htdemucs-ft-vocals.onnx`) for vocal separation at runtime.

Adapted from [joshborseth/music](https://github.com/joshborseth/music) (MIT).

## What it does

ONNX cannot hold a complex STFT directly, so `export.py` splits `HTDemucs` at
its STFT boundary:

- **Inputs** (one 7.8 s chunk at 44.1 kHz, 4096-point FFT, hop 1024):
  - `mix`: `[1, 2, 343980]` stereo waveform (`float32`)
  - `mag`: `[1, 4, 2048, 336]` complex-as-channels spectrogram (`float32`, each
    stereo channel's real then imaginary part)
- **Outputs**:
  - `spec`: `[1, 4, 2048, 336]` predicted vocals spectrogram (`float32`)
  - `wave`: `[1, 2, 343980]` time-branch vocals waveform (`float32`)

The runtime performs the STFT on the input chunk, runs the ONNX graph (via
`onnxruntime` CPU or CUDA execution provider), applies the inverse STFT to
`spec`, and sums the result with `wave`.

Before installing the model, `export.py` verifies both numerical accuracy gates
on a deterministic random chunk:

1. Split `Core` + STFT/ISTFT vs Demucs's own `HTDemucs.forward` in PyTorch
   (max abs diff `< 1e-4`; typically `0.0e+00`).
2. Exported ONNX model in ONNX Runtime (`CPUExecutionProvider`) vs PyTorch
   `Core` (max abs diff `< 1e-3`; typically `~2.4e-6` spectrogram, `~6.3e-7`
   waveform).

## How to run

Requires [uv](https://docs.astral.sh/uv/) and internet access on the first run
to download pinned Python packages and the `htdemucs_ft` weights. CPU PyTorch
wheels (`--torch-backend cpu`) are used for this one-time export; GPU
acceleration happens later at inference time via ONNX Runtime's CUDA EP.

```sh
KARAOKE_EXPORT_WORK_DIR=/path/to/export-work \
KARAOKE_MODEL_DIR=/path/to/models \
scripts/export-karaoke-model.sh
```

You can also pass the model directory as a positional argument instead of
setting `KARAOKE_MODEL_DIR`.

### Environment variables

| Variable                  | Required | Meaning                                                                                                  |
| ------------------------- | -------- | -------------------------------------------------------------------------------------------------------- |
| `KARAOKE_EXPORT_WORK_DIR` | Yes      | Scratch directory for the Python 3.12 venv and all caches (`uv`, `pip`, `torch`, `XDG`, `HF`, `TMPDIR`). |
| `KARAOKE_MODEL_DIR`       | Yes\*    | Destination directory for `htdemucs-ft-vocals.onnx` (\*or pass as the first argument).                   |
| `UV`                      | No       | Path to the `uv` executable if it is not on `PATH` (defaults to `uv`).                                   |
| `KARAOKE_MODEL_SHA256`    | No       | Optional SHA-256 hex digest to enforce strictly before installing the exported model.                    |

Nothing large is written to this repository or `$HOME`. Once
`htdemucs-ft-vocals.onnx` is installed in `KARAOKE_MODEL_DIR`, you can delete
`KARAOKE_EXPORT_WORK_DIR` to reclaim scratch space.

## Disk space and time

- **Scratch space (`KARAOKE_EXPORT_WORK_DIR`)**: ~1.6–2 GB (Python 3.12, CPU
  PyTorch/ONNX wheels + `uv` cache, and the four `htdemucs_ft` checkpoints).
- **Output (`KARAOKE_MODEL_DIR`)**: ~166 MiB (`174,264,961` bytes).
- **Duration**: ~1–3 minutes on a cold run (mostly wheel and weight downloads),
  ~15–45 seconds on a warm cache.

## Expected output and hash

Pinned package versions: `torch==2.15.0` (CPU), `torchaudio==2.11.1` (CPU),
`demucs==4.1.0`, `einops==0.8.2`, `onnx==1.23.2`, `onnxscript==0.7.2`,
`onnxruntime==1.32.0`, `numpy==2.5.5` on Python 3.12, ONNX opset 17
(`dynamo=False`).

- **File name**: `htdemucs-ft-vocals.onnx`
- **Size**: `174,264,961` bytes
- **Upstream reference SHA-256** (`joshborseth/music`):
  `c0c8b7e5062d0499a66fc7775836a8a29a7109ea04f5980a03bce683a7adaafb`
- **Linux x86_64 (AVX2) SHA-256** (same pinned versions):
  `d9064d99fc553a28b749f57a5a30effe4fb4f7e369b3b124ad0aa0d5bd9f96df`

The byte size is invariant, and exports on the same CPU architecture are
byte-for-byte reproducible. Across different CPU architectures or SIMD
instruction sets, `torch.onnx.export` constant-folds the cross-transformer's
sinusoidal positional embeddings (`sin`/`cos`/`exp`), which can differ by 1 ULP
in `float32` and change the SHA-256 while still matching PyTorch and ONNX
Runtime well within tolerance (`< 1e-4` / `< 1e-3`).

# Lyrics alignment model export

`scripts/export-align-model.sh` exports wav2vec 2.0 "large" fine-tuned for
English speech recognition (torchaudio's `WAV2VEC2_ASR_LARGE_960H`, Meta's
fairseq weights, MIT) to `wav2vec2-large-960h-letters.onnx`, through
`export_align.py`. It replaced "base" (`WAV2VEC2_ASR_BASE_960H`, 377,826,537
bytes), which the server still uses when it is the only one there.
`WAV2VEC2_ASR_LARGE_LV60K_960H` was tried too: it normalizes its input
inside a wrapper that doesn't export, and it placed sung words worse than
`LARGE_960H` (a few by seconds). The separation runner runs it on the separated vocals and
keeps each frame's letter log-probabilities as `letters.json`; the server
lines the lyrics up with them (`apps/server/src/karaoke/align.ts`).

- **Input**: `audio`, `[1, samples]` 16 kHz mono (`float32`), any length.
- **Output**: `logprobs`, `[1, frames, 29]` log-softmax over the model's
  letters (`-` blank, `|` word gap, `A`–`Z`, `'`), a frame every 20 ms.

`export_align.py` checks the export against PyTorch through ONNX Runtime on
4 s and 11 s of noise (max abs diff `< 1e-3`; typically `~3e-5`).

```sh
KARAOKE_EXPORT_WORK_DIR=/path/to/export-work \
KARAOKE_MODEL_DIR=/path/to/models \
scripts/export-align-model.sh
```

It shares the work directory's layout (and can share the directory itself)
with `export-karaoke-model.sh`; `KARAOKE_ALIGN_MODEL_SHA256` enforces an
exact hash. Scratch space is about 4 GB, the download 1.2 GB, and the
output `1,262,314,070` bytes (fp32, so the runner's CPU fallback can run it).
On Linux x86_64 with the pinned versions its SHA-256 was
`cc8a7bb87008df4d50ccb23fbfaad6c2ff3d511c8ff8b923f8f5d84e5007670b`, the same
on two exports.

# Show models export

`scripts/export-show-models.sh` exports the two models the TV's shows are
worked out with (`apps/server/src/show/`):

- `htdemucs-stems.onnx` (`174,265,098` bytes): plain HT-Demucs (`htdemucs`)
  through `export.py --stems`, the same split as the vocals model but
  answering all four sources (drums, bass, other, vocals): `spec`
  `[1, 16, 2048, 336]` and `wave` `[1, 8, 343980]`, each source's four
  spectrogram channels (or two waveform channels) in turn.
- `beat-this-final0.onnx` (`85,176,867` bytes): Beat This! (CPJKU, MIT, the
  `final0` checkpoint) through `export_beats.py`. ONNX can't hold torch's
  STFT, so the server works out each frame's magnitude spectrum (22.05 kHz,
  1024-point periodic Hann, hop 441: 50 frames a second, scaled by
  `1/sqrt(1024)`) and the graph does the mel filterbank, `log1p(1000 x)` and
  the model. Input `magnitude` `[1, 1500, 513]`; outputs `beat` and
  `downbeat` logits `[1, 1500]`. It checks the log-mel against Beat This!'s
  own (`LogMelSpect`, max abs diff `0.0`) and ONNX Runtime against PyTorch
  (`< 1e-3`).

```sh
KARAOKE_EXPORT_WORK_DIR=/path/to/export-work \
KARAOKE_MODEL_DIR=/path/to/models \
scripts/export-show-models.sh
```

It shares the work directory's layout (and can share the directory itself)
with the other exports, skips a model already there at its expected size,
and adds `beat-this==1.1.0`, `rotary-embedding-torch==0.9.2` and
`soxr==1.2.0` to the pinned packages. On Linux x86_64 with them, the
SHA-256s were
`434d47c09744dcdb642d2fe0f6b3eeda3aa59714baa1e3be1c17b091bc9e634c`
(stems) and
`e0da8fa550532dae8eee29d14a61ab2facf9ac4f3b4a7a0b3f642b0b8fa92902`
(beats). The vocals export is unchanged by `--stems`: it still matches the
upstream hash above.
