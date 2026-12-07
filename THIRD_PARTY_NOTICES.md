# Third-party notices

This repository includes code adapted from the projects below. Files adapted
from them say so in a header comment.

## joshborseth/music

<https://github.com/joshborseth/music>. Adapted in:

- `apps/server/src/catalog/` (YouTube Music catalog search, song mapping,
  suggestions, ranking, and version filtering) and its tests.
- `apps/server/src/audio/` (yt-dlp audio resolution, the download cache,
  serve-while-downloading, prefetching and byte-range serving) and their tests.
- `apps/server/src/analysis/` (EBU R128 loudness parsing, gain calculation and
  ffmpeg measurement) and its tests.
- `packages/dsp/` (YIN pitch tracking, room-level mic gating, karaoke scoring
  with automatic lag fitting, and stage note lanes and lyric timing) and their
  tests.
- `scripts/export-karaoke-model.sh` and `scripts/karaoke/export.py` (HT-Demucs
  vocals specialist ONNX export and verification).
- `packages/api/src/Lyrics.ts`, `apps/server/src/lyrics/` (LRC + enhanced word
  timing parser, LRCLIB lookup and SQLite lyrics cache) and their tests.
- `apps/web/src/tv/visuals/` (the TV's WebGL 2 scenes and shaders, the
  fractal noise texture, and the cover palette: strong and second colors,
  and the OKLab k-means backdrop color) and their tests.

```
MIT License

Copyright (c) 2026 Joshua Borseth

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Tools run as separate programs

The server runs these as subprocesses or talks to them over HTTP; none of
their code is included here.

- [yt-dlp](https://github.com/yt-dlp/yt-dlp): Unlicense.
- [bgutil-ytdlp-pot-provider](https://github.com/Brainicism/bgutil-ytdlp-pot-provider):
  GPL-3.0. Installed separately as a yt-dlp plugin and a local token server
  (`scripts/systemd/karaoke-pot.service`).
- [FFmpeg](https://ffmpeg.org/): LGPL-2.1+ / GPL-2.0+. Used as a subprocess to
  measure track loudness (`ebur128`).

## Demucs

The model export (`scripts/export-karaoke-model.sh` and
`scripts/karaoke/export.py`) uses [Demucs](https://github.com/facebookresearch/demucs),
Meta's music source separation model, which is licensed under the MIT License
(Copyright (c) Meta Platforms, Inc. and affiliates) for both its code and its
trained weights. The export downloads Demucs and its `htdemucs_ft` weights into
a scratch environment when run; neither is included in this repository, and the
exported ONNX model is not committed.

## Beat This!

The show model export (`scripts/export-show-models.sh` and
`scripts/karaoke/export_beats.py`) uses [Beat This!](https://github.com/CPJKU/beat_this),
the beat and downbeat tracker of the Institute of Computational Perception,
Johannes Kepler University Linz, licensed under the MIT License (Copyright (c)
2024 Institute of Computational Perception, JKU Linz) for both its code and its
`final0` weights. The export downloads them into a scratch environment when
run; they are not included in this repository, and the exported ONNX model is
not committed. The same export also writes HT-Demucs with all four of its
stems (`htdemucs`, under Demucs's MIT License above).

## SwiftF0

The vocals' pitch is tracked with [SwiftF0](https://github.com/lars76/swift-f0)
(Copyright (c) 2025-2026 Lars Nieradzik), licensed under the MIT License for both its
code and its model. The server downloads the ONNX model (`swift_f0/model.onnx`
at commit `d1ba77f`) when it first needs it; it is not included in this
repository. `apps/server/src/karaoke/swiftF0.ts` runs it in windows as the
package's `swift_f0/core.py` does.

## wav2vec 2.0

The lyrics alignment model export (`scripts/export-align-model.sh` and
`scripts/karaoke/export_align.py`) uses wav2vec 2.0 "large" fine-tuned for
English speech recognition on LibriSpeech 960 h, from Meta's
[fairseq](https://github.com/facebookresearch/fairseq), licensed under the MIT
License (Copyright (c) Facebook, Inc. and its affiliates), as redistributed
under the same license by torchaudio's `WAV2VEC2_ASR_LARGE_960H` bundle. The
export downloads the weights into a scratch environment when run; they are
not included in this repository, and the exported ONNX model is not
committed.
