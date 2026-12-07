"""Exports the lyrics alignment model to ONNX: wav2vec 2.0 "large" fine-tuned
for English speech recognition on LibriSpeech 960 h (Meta's fairseq weights,
MIT, as torchaudio's WAV2VEC2_ASR_LARGE_960H bundle). Run by
scripts/export-align-model.sh.

"large" hears sung words through held notes better than "base" did: on the
sync-review corpus, 88-94% of a hand-made chart's words start within 150 ms
of where it puts them (base: 79-93%), for about twice the time.

The graph takes 16 kHz mono audio, `[1, samples]`, and returns each frame's
log-probabilities over the model's letters, `[1, frames, 29]`: a frame every
20 ms. The server lines the lyrics up against them (CTC forced alignment),
so the model never has to guess the words. The export is checked against
PyTorch through ONNX Runtime.

    python export_align.py <out.onnx>
"""

import argparse

import numpy as np
import onnxruntime as ort
import torch
from torchaudio.pipelines import WAV2VEC2_ASR_LARGE_960H as BUNDLE

# The letters in the order the server reads them (`apps/server/src/karaoke/letters.ts`).
LABELS = ("-", "|", "E", "T", "A", "O", "N", "I", "H", "S", "R", "D", "L", "U", "M", "W", "C", "F", "G", "Y", "P", "B", "V", "K", "'", "X", "J", "Q", "Z")
TOLERANCE = 1e-3


class Letters(torch.nn.Module):
    def __init__(self, model: torch.nn.Module):
        super().__init__()
        self.model = model

    def forward(self, audio):
        emissions, _ = self.model(audio)
        return torch.log_softmax(emissions, dim=-1)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("out")
    out = parser.parse_args().out
    if tuple(BUNDLE.get_labels()) != LABELS:
        raise SystemExit(f"The bundle's letters changed: {BUNDLE.get_labels()}")
    if BUNDLE._normalize_waveform:
        raise SystemExit("The bundle now normalizes its input; the export would need to as well")
    torch.manual_seed(0)
    model = Letters(BUNDLE.get_model().eval()).eval()
    example = torch.randn(1, 16000 * 4) * 0.1
    with torch.inference_mode():
        expected = model(example).numpy()
    torch.onnx.export(
        model,
        (example,),
        out,
        input_names=["audio"],
        output_names=["logprobs"],
        dynamic_axes={"audio": {1: "samples"}, "logprobs": {1: "frames"}},
        opset_version=18,
        dynamo=False,
    )
    session = ort.InferenceSession(out, providers=["CPUExecutionProvider"])
    for seconds in (4, 11):
        audio = (torch.randn(1, 16000 * seconds) * 0.1).numpy()
        with torch.inference_mode():
            reference = model(torch.from_numpy(audio)).numpy()
        actual = session.run(["logprobs"], {"audio": audio})[0]
        error = float(np.max(np.abs(actual - reference)))
        print(f"{seconds} s: {actual.shape[1]} frames, max error {error:.2e}")
        if actual.shape != reference.shape or error > TOLERANCE:
            raise SystemExit(f"ONNX Runtime differs from PyTorch by {error}")
    del expected


if __name__ == "__main__":
    main()
