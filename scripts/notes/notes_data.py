"""Songs as the note model sees them: features, labels, decoding and scoring.

A prepared song is `<data>/karaoke/<id>/pitch.json` and `letters.json` (the
server's own files) and `<eval>/<id>/ultrastar.txt` (a hand-made chart),
`fit2.json` (how the scorer's fit lines it up with our copy, and how well:
`note-training-fit.ts`) and `ours.json` (`note-training-words.ts`: where the
server heard the words, and the rules' notes).

The features here must stay the same as `apps/server/src/karaoke/noteModel.ts`
computes them: change both together.
"""

import base64
import json
import os
import re

import numpy as np

GRID = 100
ONSET_SECONDS = 0.1
PITCH_SEMITONES = 1
VOWELS = "AEIOUY"
LABELS = "-|ETAONIHSRDLUMWCFGYPBVK'XJQZ"

FEATURE_GROUPS = {
    "pitch": ["voiced", "pitch", "d1", "d2", "d4", "since", "until"],
    "level": ["level", "dlevel", "gate"],
    "letters": ["blank", "gap", "vowel", "consonant", "dblank"],
    "letters29": ["l%d" % i for i in range(29)],
    "words": ["word_start", "in_word"],
    "conf": ["conf", "rawpitch_d1"],
}


# ---------------------------------------------------------------- files


def read_pitch(path):
    stored = json.load(open(path, encoding="utf8"))
    midi = np.array([np.nan if c is None else c / 100 for c in stored["cents"]], dtype=np.float32)
    rms = np.array(stored["rms"], dtype=np.float32) / 1e6
    return stored["frameRate"], midi, rms


def read_letters(path):
    stored = json.load(open(path, encoding="utf8"))
    assert stored["labels"] == LABELS
    data = np.frombuffer(base64.b64decode(stored["data"]), dtype=np.uint8)
    log_probs = -data.reshape(stored["frames"], len(LABELS)).astype(np.float32) / 8
    return stored["frameRate"], log_probs


def read_ultrastar(text):
    """Pitched notes [start, end, midi], unpitched spans [start, end] and word starts, in the chart's own seconds."""
    lines = text.splitlines()
    header = {}
    for line in lines:
        found = re.match(r"^#([A-Z0-9]+):(.*)$", line.strip(), re.I)
        if found:
            header[found.group(1).upper()] = found.group(2).strip()

    def number(key, otherwise):
        try:
            value = float(header.get(key, "").replace(",", "."))
        except ValueError:
            return otherwise
        return value if np.isfinite(value) else otherwise

    beat = 60 / (number("BPM", 120) * 4)
    gap = number("GAP", 0) / 1000
    relative = header.get("RELATIVE", "").lower() == "yes"
    base = 0
    notes, unpitched = [], []
    skipping = False
    for line in lines:
        part = re.match(r"^P\s*(\d)", line)
        if part:
            # A duet: only the first singer's part is read.
            skipping = part.group(1) != "1"
            base = 0
            continue
        if line.strip() == "E":
            break
        if skipping:
            continue
        found = re.match(r"^([:*FRG])\s*(-?\d+)\s+(\d+)\s+(-?\d+)\s?(.*)$", line)
        if not found:
            if line.startswith("-") and relative:
                parts = line[1:].split()
                base += float(parts[-1]) if parts else 0
            continue
        kind, at, length, pitch = found.group(1), int(found.group(2)), int(found.group(3)), int(found.group(4))
        start = gap + (base + at) * beat
        if kind in "FRG":
            unpitched.append((start, start + length * beat))
        else:
            notes.append((start, start + length * beat, pitch + 60))
    return np.array(notes, dtype=np.float64).reshape(-1, 3), np.array(unpitched, dtype=np.float64).reshape(-1, 2), header


EDGE_SECONDS = 1e-6
EDIT_SECONDS = 0.5
MARGIN_SECONDS = 1.0


def apply_fit(notes, fit, extra=0.0):
    """The chart's notes on our copy's clock, as `applyFit` in humanChart.ts places them.

    `fit` is the yardstick's: segments of the chart (in its own seconds), each
    with the seconds added at its start and its end, straight between, and
    the semitones added to its pitches. A note that starts in no segment has
    no place in our copy and is left out.
    """
    out = []
    for note in notes:
        for segment in fit["segments"]:
            if segment["from"] - EDGE_SECONDS <= note[0] < segment["to"] - EDGE_SECONDS:
                length = segment["to"] - segment["from"]
                part = 0.0 if length <= 0 else (note[0] - segment["from"]) / length
                shift = segment["startShift"] + part * (segment["endShift"] - segment["startShift"]) + extra
                moved = [note[0] + shift, note[1] + shift]
                if len(note) > 2:
                    moved.append(note[2] + fit["transpose"])
                out.append(moved)
                break
    return np.array(out, dtype=np.float64).reshape(-1, notes.shape[1])


def judged_spans(fit, extra=0.0):
    """The stretches of our copy the chart speaks for: each segment's, joined across a gap that is no edit."""
    spans = []
    for index, segment in enumerate(fit["segments"]):
        start = segment["from"] + segment["startShift"] + extra
        end = segment["to"] + segment["endShift"] + extra
        before = fit["segments"][index - 1] if index > 0 else None
        if spans and before is not None and abs(segment["startShift"] - before["endShift"]) <= EDIT_SECONDS:
            spans[-1][1] = max(spans[-1][1], end)
        else:
            spans.append([start, end])
    return spans


# ---------------------------------------------------------------- features


def song_features(rate, midi, rms, letters_rate, log_probs, words, conf=None, raw=None):
    """`frames × features` and their names. Everything is relative to the song: no absolute pitch or level."""
    frames = len(midi)
    voiced = ~np.isnan(midi)
    centre = np.median(midi[voiced]) if voiced.any() else 60.0
    pitch = np.where(voiced, (midi - centre) / 12, 0).astype(np.float32)

    def delta(lag):
        out = np.zeros(frames, dtype=np.float32)
        both = voiced[lag:] & voiced[:-lag]
        out[lag:][both] = np.clip(midi[lag:][both] - midi[:-lag][both], -4, 4) / 4
        return out

    # Frames since the voice started and until it stops, to half a second.
    cap = int(round(0.5 * rate))
    since = np.zeros(frames, dtype=np.float32)
    until = np.zeros(frames, dtype=np.float32)
    run = 0
    for t in range(frames):
        run = run + 1 if voiced[t] else 0
        since[t] = min(run, cap) / cap
    run = 0
    for t in range(frames - 1, -1, -1):
        run = run + 1 if voiced[t] else 0
        until[t] = min(run, cap) / cap

    loud = np.sort(rms)
    reference = max(float(loud[int(len(loud) * 0.95)]) if frames else 0.0, 1e-6)
    level = np.clip(np.log10(np.maximum(rms, 1e-7) / reference), -3, 0.5).astype(np.float32) / 3 + 0.5
    dlevel = np.zeros(frames, dtype=np.float32)
    dlevel[1:] = np.clip(level[1:] - level[:-1], -0.3, 0.3) / 0.3
    gate = (voiced & (rms >= max(0.08 * reference, 1e-4))).astype(np.float32)

    columns = {
        "voiced": voiced.astype(np.float32), "pitch": pitch, "d1": delta(1), "d2": delta(2), "d4": delta(4),
        "since": since, "until": until, "level": level, "dlevel": dlevel, "gate": gate,
    }

    # The letters, a frame every 20 ms, read off at each pitch frame's time (straight between frames).
    if log_probs is not None and len(log_probs) > 1:
        probs = np.exp(log_probs)
        vowel = probs[:, [LABELS.index(c) for c in VOWELS]].sum(axis=1)
        groups = np.stack([probs[:, 0], probs[:, 1], vowel, 1 - probs[:, 0] - probs[:, 1] - vowel], axis=1)
        at = np.arange(frames) * (letters_rate / rate)
        low = np.clip(np.floor(at).astype(int), 0, len(groups) - 1)
        high = np.clip(low + 1, 0, len(groups) - 1)
        part = (at - np.floor(at))[:, None].astype(np.float32)
        heard = (groups[low] * (1 - part) + groups[high] * part).astype(np.float32)
        heard[at > len(groups) - 1] = np.array([1, 0, 0, 0], dtype=np.float32)
        every = (probs[low] * (1 - part) + probs[high] * part).astype(np.float32)
        every[at > len(groups) - 1] = 0
        every[at > len(groups) - 1, 0] = 1
    else:
        heard = np.tile(np.array([1, 0, 0, 0], dtype=np.float32), (frames, 1))
        every = np.zeros((frames, len(LABELS)), dtype=np.float32)
        every[:, 0] = 1
    for i in range(len(LABELS)):
        columns["l%d" % i] = every[:, i]
    columns["blank"], columns["gap"], columns["vowel"], columns["consonant"] = heard.T
    dblank = np.zeros(frames, dtype=np.float32)
    dblank[1:] = heard[1:, 0] - heard[:-1, 0]
    columns["dblank"] = dblank

    word_start = np.zeros(frames, dtype=np.float32)
    in_word = np.zeros(frames, dtype=np.float32)
    for start, end in words:
        t = int(round(start * rate))
        for k, weight in ((-1, 0.5), (0, 1.0), (1, 0.5)):
            if 0 <= t + k < frames:
                word_start[t + k] = max(word_start[t + k], weight)
        in_word[max(0, t):max(0, min(frames, int(round(end * rate))))] = 1
    columns["word_start"] = word_start
    columns["in_word"] = in_word

    if conf is not None:
        columns["conf"] = conf.astype(np.float32)
        rawd = np.zeros(frames, dtype=np.float32)
        rawd[1:] = np.clip(raw[1:] - raw[:-1], -4, 4) / 4
        columns["rawpitch_d1"] = rawd
    names = [name for group in FEATURE_GROUPS.values() for name in group if name in columns]
    return np.stack([columns[name] for name in names], axis=1), names


# ---------------------------------------------------------------- labels


def song_labels(rate, frames, notes, unpitched, spans, sigma_frames=1.5):
    """Per frame: onset (a soft bump at each note's start), active, a note's own pitch, and whether the frame counts."""
    onset = np.zeros(frames, dtype=np.float32)
    active = np.zeros(frames, dtype=np.float32)
    note_pitch = np.full(frames, np.nan, dtype=np.float32)
    weight = np.zeros(frames, dtype=np.float32)
    if len(notes) == 0:
        return onset, active, note_pitch, weight
    reach = int(np.ceil(3 * sigma_frames))
    for start, end, midi in notes:
        a = int(round(start * rate))
        b = max(a + 1, int(round(end * rate)))
        active[max(0, a):max(0, min(frames, b))] = 1
        note_pitch[max(0, a):max(0, min(frames, b))] = midi
        centre = start * rate
        for t in range(a - reach, a + reach + 1):
            if 0 <= t < frames:
                onset[t] = max(onset[t], np.exp(-0.5 * ((t - centre) / sigma_frames) ** 2))
    # Only where the chart speaks: from a second before each stretch of it to a second after.
    for start, end in spans:
        first = int(round((start - MARGIN_SECONDS) * rate))
        last = int(round((end + MARGIN_SECONDS) * rate))
        weight[max(0, first):max(0, min(frames, last))] = 1
    # Rap and freestyle notes say someone sings there, but not what: frames around them teach nothing.
    for start, end in unpitched:
        a = int(round((start - 0.15) * rate))
        b = int(round((end + 0.15) * rate))
        weight[max(0, a):max(0, min(frames, b))] = 0
    return onset, active, note_pitch, weight


# ---------------------------------------------------------------- decoding


def held_pitch(values, tuning=0.0):
    """The semitone most frames sit on, and the median of those frames."""
    steps = np.round(values - tuning)
    best = None
    for step in np.unique(steps):
        held = values[steps == step]
        if best is None or len(held) > len(best):
            best = held
    return float(np.median(best))


def tuning_of(notes):
    """How far the notes sit from concert pitch, -0.5 to 0.5 semitones (`tuningOf` in chart.ts)."""
    if len(notes) == 0:
        return 0.0
    angle = 2 * np.pi * (notes[:, 2] - np.round(notes[:, 2]))
    weight = notes[:, 1] - notes[:, 0]
    sine, cosine = np.sum(weight * np.sin(angle)), np.sum(weight * np.cos(angle))
    return 0.0 if sine == 0 and cosine == 0 else float(np.arctan2(sine, cosine) / (2 * np.pi))


def decode(onset, active, rate, midi, onset_threshold=0.35, active_threshold=0.5, min_seconds=0.06, reach=3,
           above=None, pitch="learned", snap="none"):
    """Notes [start, end, midi] from the model's per-frame onset and active probabilities."""
    frames = len(onset)
    peaks = []
    for t in range(frames):
        if onset[t] < onset_threshold:
            continue
        low, high = max(0, t - reach), min(frames, t + reach + 1)
        if onset[t] >= onset[low:high].max() and (not peaks or t - peaks[-1] > reach or onset[t] > onset[peaks[-1]]):
            if peaks and t - peaks[-1] <= reach:
                peaks[-1] = t
            else:
                peaks.append(t)
    notes = []
    for i, start in enumerate(peaks):
        limit = peaks[i + 1] if i + 1 < len(peaks) else frames
        # A parabola through the peak and its neighbours places the start between frames.
        fine = float(start)
        if 0 < start < frames - 1:
            a, b, c = onset[start - 1], onset[start], onset[start + 1]
            if (a - 2 * b + c) < -1e-6:
                fine = start + float(np.clip(0.5 * (a - c) / (a - 2 * b + c), -0.5, 0.5))
        end = start + 1
        quiet = 0
        t = start + 1
        while t < limit:
            if active[t] >= active_threshold:
                end = t + 1
                quiet = 0
            else:
                quiet += 1
                if quiet > 2 and t - start > 2:
                    break
            t += 1
        if (end - fine) / rate < min_seconds:
            continue
        voiced = ~np.isnan(midi[start:end])
        sung = midi[start:end][voiced]
        if len(sung) == 0:
            continue
        if pitch == "learned" and above is not None:
            # Each frame says where its note sits above its own pitch: the middle of what they say.
            value = float(np.median(sung + above[start:end][voiced]))
        else:
            value = held_pitch(sung)
        notes.append((fine / rate, end / rate, value))
    notes = np.array(notes, dtype=np.float64).reshape(-1, 3)
    if snap != "none" and len(notes):
        # As a charter does: every note on a semitone of the song's own tuning.
        tuning = tuning_of(notes)
        notes[:, 2] = np.round(notes[:, 2] - tuning) + (tuning if snap == "tuned" else 0.0)
    return notes


# ---------------------------------------------------------------- scoring (as chart-vs-human.ts)


def raster(notes, frames):
    out = np.full(frames, np.nan, dtype=np.float32)
    for start, end, midi in notes:
        a = max(0, int(np.floor(start * GRID + 0.5)))
        b = min(frames, int(np.floor(end * GRID + 0.5)))
        if b > a:
            out[a:b] = midi
    return out


def score(ours, theirs, duration, spans=None):
    """F1, P, R, onset ms, covered, pitch, extra: as the scorer counts them (`scoreNotes` in humanChart.ts)."""
    frames = int(np.ceil(duration * GRID))
    if len(theirs) == 0:
        return None
    if spans is None:
        spans = [[theirs[0, 0], theirs[-1, 1]]]
    if len(ours):
        judged = np.zeros(len(ours), dtype=bool)
        for start, end in spans:
            judged |= (ours[:, 1] > start - MARGIN_SECONDS) & (ours[:, 0] < end + MARGIN_SECONDS)
        ours = ours[judged]
    used = np.zeros(len(theirs), dtype=bool)
    hits = 0
    for start, _end, midi in ours:
        gaps = np.abs(theirs[:, 0] - start)
        ok = (~used) & (gaps <= ONSET_SECONDS) & (np.abs(theirs[:, 2] - midi) <= PITCH_SEMITONES)
        if ok.any():
            best = np.where(ok)[0][np.argmin(gaps[ok])]
            used[best] = True
            hits += 1
    precision = hits / len(ours) if len(ours) else 0.0
    recall = hits / len(theirs)
    onsets = [np.min(np.abs(theirs[:, 0] - start)) for start, _e, _m in ours]
    mine, other = raster(ours, frames), raster(theirs, frames)
    has_mine, has_other = ~np.isnan(mine), ~np.isnan(other)
    both = has_mine & has_other
    right = both & (np.abs(np.nan_to_num(mine) - np.nan_to_num(other)) <= PITCH_SEMITONES)
    return {
        "notes": len(ours),
        "F1": 100 * (0 if precision + recall == 0 else 2 * precision * recall / (precision + recall)),
        "P": 100 * precision,
        "R": 100 * recall,
        "onset": 1000 * float(np.median(onsets)) if onsets else float("nan"),
        "covered": 100 * both.sum() / max(1, has_other.sum()),
        "pitch": 100 * right.sum() / max(1, both.sum()),
        "extra": 100 * (has_mine & ~has_other).sum() / max(1, has_mine.sum()),
    }


# ---------------------------------------------------------------- a song


class Song:
    def __init__(self, data_dir, eval_dir, song_id):
        self.id = song_id
        song_dir = os.path.join(data_dir, "karaoke", song_id)
        here = os.path.join(eval_dir, song_id)
        self.rate, self.midi, self.rms = read_pitch(os.path.join(song_dir, "pitch.json"))
        letters = os.path.join(song_dir, "letters.json")
        self.letters_rate, self.log_probs = read_letters(letters) if os.path.exists(letters) else (50, None)
        self.frames = len(self.midi)
        self.duration = self.frames / self.rate
        ours = json.load(open(os.path.join(here, "ours.json"), encoding="utf8"))
        self.words = np.array(ours["words"], dtype=np.float64).reshape(-1, 2)
        self.heard_words = np.array(ours["heardWords"], dtype=np.float64).reshape(-1, 3)
        self.lyric_words = ours.get("lyricWords", 0)
        self.rule_notes = np.array(ours["notes"], dtype=np.float64).reshape(-1, 3)
        self.rule_heard = np.array(ours["heardNotes"], dtype=np.float64).reshape(-1, 3)
        text = open(os.path.join(here, "ultrastar.txt"), encoding="utf8", errors="replace").read()
        self.chart_notes, self.chart_unpitched, self.header = read_ultrastar(text)
        kept = json.load(open(os.path.join(here, "fit2.json"), encoding="utf8"))
        self.fit = kept["fit"]
        # What the fit is worth: the share of the chart's frames that agree with the vocals' pitch, and
        # how long after the chart's notes the voice starts (ms, the median over clean starts).
        self.agree, self.onset_ms, self.dropped = kept["agree"], kept["onsetMs"], kept["dropped"]
        self.clean_onsets = kept.get("onsets", 0)
        self.extra_shift = 0.0
        conf = os.path.join(song_dir, "confidence.npz")
        self.conf = self.raw = None
        if os.path.exists(conf):
            stored = np.load(conf)
            self.conf, self.raw = stored["confidence"][:self.frames], stored["midi"][:self.frames]

    def level_onsets(self, target_ms, most_ms=60.0, least_onsets=15):
        """Moves the chart so the voice starts as long after its notes as in other songs.

        A fit by pitch leaves a chart some tens of ms early or late as a whole
        (and charters differ): labels that wander by song teach the model a
        blurred onset. Only for training: scoring is against the fit as it is.
        """
        if self.clean_onsets >= least_onsets and self.onset_ms is not None:
            self.extra_shift = float(np.clip(self.onset_ms - target_ms, -most_ms, most_ms)) / 1000

    def human(self):
        return apply_fit(self.chart_notes, self.fit, self.extra_shift)

    def unpitched(self):
        return apply_fit(self.chart_unpitched, self.fit, self.extra_shift)

    def spans(self):
        return judged_spans(self.fit, self.extra_shift)

    def score(self, notes):
        return score(notes, self.human(), self.duration, self.spans())

    def features(self):
        return song_features(self.rate, self.midi, self.rms, self.letters_rate, self.log_probs, self.words,
                             self.conf, self.raw)

    def labels(self, sigma_frames=1.5):
        return song_labels(self.rate, self.frames, self.human(), self.unpitched(), self.spans(), sigma_frames)
