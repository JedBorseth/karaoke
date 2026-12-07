# Usage: python whisper_words.py <vocals audio> <out.json> [model]
import json, sys, time
import subprocess
import numpy as np
from faster_whisper import WhisperModel
src, out = sys.argv[1], sys.argv[2]
name = sys.argv[3] if len(sys.argv) > 3 else "large-v3"
t = time.time()
model = WhisperModel(name, device="cpu", compute_type="int8", cpu_threads=16)
raw = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", src, "-f", "f32le", "-ac", "1", "-ar", "16000", "-"], capture_output=True, check=True).stdout
audio = np.frombuffer(raw, dtype=np.float32)
segments, info = model.transcribe(audio, language="en", word_timestamps=True, beam_size=5, vad_filter=False, condition_on_previous_text=False)
words = []
for seg in segments:
    for w in seg.words or []:
        words.append({"text": w.word.strip(), "start": round(w.start, 3), "end": round(w.end, 3), "p": round(w.probability, 3)})
json.dump({"model": name, "words": words}, open(out, "w"))
print(f"{len(words)} words in {time.time()-t:.0f}s")
