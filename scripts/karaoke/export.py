# Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth).
"""Exports the vocals specialist of HT-Demucs fine-tuned (Meta's Demucs v4,
MIT for its code and weights) to ONNX, for the karaoke separation on the
server. Run by scripts/export-karaoke-model.sh.

With `--stems`, exports plain HT-Demucs instead, with all four of its
sources (drums, bass, other, vocals, in that order), for the TV's show:
the server reads each stem's energy and hits from them. Run by
scripts/export-show-models.sh.

ONNX can't hold a complex STFT, so the STFT and its inverse stay outside the
graph: the graph takes a chunk's stereo audio and its spectrogram in
complex-as-channels form, and returns the vocals' spectrogram and the time
branch's vocals, which the caller adds up after its inverse STFT. The split
model is checked against Demucs's own forward pass through PyTorch, then
exported to ONNX and checked through ONNX Runtime.

    python export.py [--stems] <out.onnx>
"""

import argparse

import numpy as np
import onnxruntime as ort
import torch
from demucs.htdemucs import HTDemucs
from demucs.pretrained import get_model
from einops import rearrange

# The split model may differ from Demucs by this much, and ONNX Runtime may
# differ from the split model by this much.
PYTORCH_TOLERANCE = 1e-4
ORT_TOLERANCE = 1e-3


class Core(torch.nn.Module):
    def __init__(self, m: HTDemucs, source: int | None):
        super().__init__()
        self.m = m
        # One source's index, or None for all of them.
        self.source = source

    def forward(self, mix, mag):
        # HTDemucs.forward from after its STFT to before its inverse STFT.
        source = self.source
        self = self.m
        x = mag
        B, C, Fq, T = x.shape
        mean = x.mean(dim=(1, 2, 3), keepdim=True)
        std = x.std(dim=(1, 2, 3), keepdim=True)
        x = (x - mean) / (1e-5 + std)
        xt = mix
        meant = xt.mean(dim=(1, 2), keepdim=True)
        stdt = xt.std(dim=(1, 2), keepdim=True)
        xt = (xt - meant) / (1e-5 + stdt)
        saved, saved_t, lengths, lengths_t = [], [], [], []
        for idx, encode in enumerate(self.encoder):
            lengths.append(x.shape[-1])
            inject = None
            if idx < len(self.tencoder):
                lengths_t.append(xt.shape[-1])
                tenc = self.tencoder[idx]
                xt = tenc(xt)
                if not tenc.empty:
                    saved_t.append(xt)
                else:
                    inject = xt
            x = encode(x, inject)
            if idx == 0 and self.freq_emb is not None:
                frs = torch.arange(x.shape[-2], device=x.device)
                emb = self.freq_emb(frs).t()[None, :, :, None].expand_as(x)
                x = x + self.freq_emb_scale * emb
            saved.append(x)
        if self.crosstransformer:
            if self.bottom_channels:
                b, c, f, t = x.shape
                x = rearrange(x, "b c f t-> b c (f t)")
                x = self.channel_upsampler(x)
                x = rearrange(x, "b c (f t)-> b c f t", f=f)
                xt = self.channel_upsampler_t(xt)
            x, xt = self.crosstransformer(x, xt)
            if self.bottom_channels:
                x = rearrange(x, "b c f t-> b c (f t)")
                x = self.channel_downsampler(x)
                x = rearrange(x, "b c (f t)-> b c f t", f=f)
                xt = self.channel_downsampler_t(xt)
        for idx, decode in enumerate(self.decoder):
            skip = saved.pop(-1)
            x, pre = decode(x, skip, lengths.pop(-1))
            offset = self.depth - len(self.tdecoder)
            if idx >= offset:
                tdec = self.tdecoder[idx - offset]
                length_t = lengths_t.pop(-1)
                if tdec.empty:
                    pre = pre[:, :, 0]
                    xt, _ = tdec(pre, None, length_t)
                else:
                    skip = saved_t.pop(-1)
                    xt, _ = tdec(xt, skip, length_t)
        S = len(self.sources)
        x = x.view(B, S, -1, Fq, T)
        x = x * std[:, None] + mean[:, None]
        xt = xt.view(B, S, -1, mix.shape[-1])
        xt = xt * stdt[:, None] + meant[:, None]
        if source is None:
            # Every source: [1, S × 4, F, T] and [1, S × 2, L].
            return x.reshape(B, -1, Fq, T), xt.reshape(B, -1, mix.shape[-1])
        # One source: [1, 4 (each channel real, then imaginary), F, T] and [1, 2, L].
        return x[:, source], xt[:, source]


def vocals_specialist() -> tuple[HTDemucs, int]:
    bag = get_model("htdemucs_ft")
    # The bag holds one specialist per source, each with weight 1 for its own.
    vocal_index = bag.sources.index("vocals")
    model = None
    for sub, weights in zip(bag.models, bag.weights):
        if weights[vocal_index] == 1 and sum(weights) == 1:
            model = sub
    assert isinstance(model, HTDemucs), type(model)
    model.eval()
    assert model.cac and model.samplerate == 44100 and model.nfft == 4096
    return model, vocal_index


def all_sources() -> HTDemucs:
    bag = get_model("htdemucs")
    assert len(bag.models) == 1
    model = bag.models[0]
    assert isinstance(model, HTDemucs), type(model)
    model.eval()
    assert model.cac and model.samplerate == 44100 and model.nfft == 4096
    assert list(model.sources) == ["drums", "bass", "other", "vocals"], model.sources
    return model


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Export the HT-Demucs fine-tuned vocals specialist (or, with --stems, HT-Demucs) to ONNX."
    )
    parser.add_argument("--stems", action="store_true", help="plain HT-Demucs, every source")
    parser.add_argument("out", help="where to write the ONNX model")
    args = parser.parse_args()
    out_path = args.out

    if args.stems:
        model, vocal_index = all_sources(), None
    else:
        model, vocal_index = vocals_specialist()
    length = int(model.segment * model.samplerate)
    core = Core(model, vocal_index).eval()

    torch.manual_seed(0)
    mix = torch.randn(1, 2, length) * 0.1
    with torch.no_grad():
        mag = model._magnitude(model._spec(mix))
        spec_out, time_out = core(mix, mag)
        ref = model(mix)[0] if vocal_index is None else model(mix)[0, vocal_index][None]
        sources = ref.shape[0]
        m = spec_out.view(1, sources, -1, 2, mag.shape[2], mag.shape[3]).permute(0, 1, 2, 4, 5, 3)
        ours = model._ispec(torch.view_as_complex(m.contiguous()), length)[0] + time_out[0].view(sources, 2, -1)
        diff = (ours - ref).abs().max().item()
    print(f"The split model differs from Demucs by {diff:.1e} (tolerance {PYTORCH_TOLERANCE:.0e}).")
    assert diff < PYTORCH_TOLERANCE, f"the split model differs from Demucs by {diff}"

    torch.onnx.export(
        core,
        (mix, mag),
        out_path,
        input_names=["mix", "mag"],
        output_names=["spec", "wave"],
        opset_version=17,
        dynamo=False,
    )

    session = ort.InferenceSession(out_path, providers=["CPUExecutionProvider"])
    spec_o, wave_o = session.run(None, {"mix": mix.numpy(), "mag": mag.numpy()})
    spec_diff = float(np.abs(spec_o - spec_out.numpy()).max())
    wave_diff = float(np.abs(wave_o - time_out.numpy()).max())
    print(
        f"ONNX Runtime differs from PyTorch by {spec_diff:.1e} (spectrogram) "
        f"and {wave_diff:.1e} (wave), tolerance {ORT_TOLERANCE:.0e}."
    )
    assert spec_diff < ORT_TOLERANCE and wave_diff < ORT_TOLERANCE, (spec_diff, wave_diff)
    print(f"Exported {out_path}; ONNX Runtime matches PyTorch to {max(spec_diff, wave_diff):.1e}")


if __name__ == "__main__":
    main()
