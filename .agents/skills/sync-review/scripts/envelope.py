# python env.py <vocals> <from> <to> [step]: loudness bars of the vocals
import subprocess, sys, numpy as np
src, a, b = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]); step = float(sys.argv[4]) if len(sys.argv) > 4 else 0.05
raw = subprocess.run(["ffmpeg","-loglevel","error","-i",src,"-f","f32le","-ac","1","-ar","16000","-"],capture_output=True,check=True).stdout
x = np.frombuffer(raw, dtype=np.float32); h = int(16000*step)
rms = np.sqrt(np.convolve(x**2, np.ones(h)/h, mode="same"))[::h]; ref = np.quantile(rms, 0.95)
for i in range(int(a/step), int(b/step)):
    print(f"{i*step:7.2f} " + "#"*int(round(40*min(1.5, rms[i]/ref))))
