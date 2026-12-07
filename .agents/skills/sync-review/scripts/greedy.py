# python greedy.py <letters.json> <from> <to>: what the letter model hears, greedy, with times
import base64, json, sys
d = json.load(open(sys.argv[1])); a, b = float(sys.argv[2]), float(sys.argv[3])
labels, rate, W = d["labels"], d["frameRate"], len(d["labels"])
raw = base64.b64decode(d["data"])
out, prev = [], None
for t in range(int(a * rate), min(d["frames"], int(b * rate))):
    row = raw[t * W:(t + 1) * W]; k = min(range(W), key=lambda c: row[c])
    if k != prev and k != 0:
        out.append(f"{labels[k]}@{t / rate:.2f}" if labels[k] == "|" or prev in (0, 1, None) else labels[k])
    prev = k
print(" ".join(out))
