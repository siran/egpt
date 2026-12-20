# kokoro-render.py — one text file -> one WAV via kokoro-onnx (called by synthesizer.mjs).
# usage: kokoro-render.py MODEL VOICES VOICE LANG INPUT_TXT OUTPUT_WAV
import sys
import soundfile as sf
from kokoro_onnx import Kokoro

model, voices, voice, lang, src, dst = sys.argv[1:7]
with open(src, encoding='utf-8') as f:
    text = f.read()
samples, rate = Kokoro(model, voices).create(text, voice=voice, speed=1.0, lang=lang)
sf.write(dst, samples, rate)
