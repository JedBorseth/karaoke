"""Exports the Beat This! beat tracker (CPJKU, MIT, `final0` checkpoint) to
ONNX, for the TV's show: the server finds each song's beats and downbeats
with it. Run by scripts/export-show-models.sh.

The model reads a log-mel spectrogram (22.05 kHz, 1024-point FFT, hop 441:
50 frames a second, 128 slaney mel bands from 30 Hz to 11 kHz). ONNX can't
hold torch's STFT, so the caller works out each frame's magnitude spectrum
(`magnitudes` here: a periodic Hann window, centered with reflected
edges, scaled by `1 / sqrt(N_FFT)` as torchaudio's
`normalized="frame_length"`), and the graph does the rest: the mel
filterbank, `log1p(1000 x)`, and the model. It takes a fixed chunk of
`CHUNK` frames, as Beat This!'s own inference splits a song.

    python export_beats.py <out.onnx>
"""

import argparse

import numpy as np
import onnxruntime as ort
import torch
import torchaudio
from beat_this.inference import load_model
from beat_this.preprocessing import LogMelSpect

CHUNK = 1500
N_FFT = 1024
HOP = 441
SAMPLE_RATE = 22050
TOLERANCE = 1e-3


class Core(torch.nn.Module):
    def __init__(self, model: torch.nn.Module, filterbank: torch.Tensor):
        super().__init__()
        self.model = model
        # [N_FFT / 2 + 1, 128]
        self.register_buffer("filterbank", filterbank)

    def forward(self, magnitude):
        # magnitude: [1, CHUNK, N_FFT / 2 + 1]
        mel = torch.matmul(magnitude, self.filterbank)
        out = self.model(torch.log1p(1000 * mel))
        return out["beat"], out["downbeat"]


def magnitudes(signal: torch.Tensor) -> torch.Tensor:
    """[frames, N_FFT / 2 + 1], as torchaudio's spectrogram with `normalized="frame_length"`, `power=1`."""
    window = torch.hann_window(N_FFT)
    spec = torch.stft(
        signal,
        N_FFT,
        hop_length=HOP,
        win_length=N_FFT,
        window=window,
        center=True,
        pad_mode="reflect",
        normalized=False,
        onesided=True,
        return_complex=True,
    )
    return (spec.abs() / N_FFT**0.5).T


def main() -> None:
    parser = argparse.ArgumentParser(description="Export Beat This! to ONNX.")
    parser.add_argument("out", help="where to write the ONNX model")
    args = parser.parse_args()

    model = load_model("final0", "cpu").eval()
    reference = LogMelSpect()
    filterbank = reference.spect_class.mel_scale.fb.clone()
    core = Core(model, filterbank).eval()

    torch.manual_seed(0)
    signal = torch.randn(SAMPLE_RATE * 20) * 0.1
    with torch.no_grad():
        mag = magnitudes(signal)
        ours = torch.log1p(1000 * torch.matmul(mag, filterbank))
        theirs = reference(signal)
        diff = (ours - theirs).abs().max().item()
        print(f"The split log-mel differs from Beat This!'s by {diff:.1e}.")
        assert diff < 1e-4, diff
        padded = torch.zeros(1, CHUNK, N_FFT // 2 + 1)
        padded[0, : mag.shape[0]] = mag
        beat, downbeat = core(padded)
        ref = model(torch.log1p(1000 * torch.matmul(padded, filterbank)))
        assert (beat - ref["beat"]).abs().max().item() == 0

    torch.onnx.export(
        core,
        (padded,),
        args.out,
        input_names=["magnitude"],
        output_names=["beat", "downbeat"],
        opset_version=17,
        dynamo=False,
    )

    session = ort.InferenceSession(args.out, providers=["CPUExecutionProvider"])
    beat_o, downbeat_o = session.run(None, {"magnitude": padded.numpy()})
    beat_diff = float(np.abs(beat_o - beat.numpy()).max())
    downbeat_diff = float(np.abs(downbeat_o - downbeat.numpy()).max())
    print(
        f"ONNX Runtime differs from PyTorch by {beat_diff:.1e} (beats) "
        f"and {downbeat_diff:.1e} (downbeats), tolerance {TOLERANCE:.0e}."
    )
    assert beat_diff < TOLERANCE and downbeat_diff < TOLERANCE, (beat_diff, downbeat_diff)
    print(f"Exported {args.out}")


if __name__ == "__main__":
    main()
