# kokoro-render.py — long-running Kokoro host (spawned once by synthesizer.mjs, model stays loaded).
# usage: kokoro-render.py MODEL VOICES
# stdin: one JSON per line {text_path, wav_path, voice, lang}; stdout: one JSON per line {ok:true} | {ok:false, error}
import json
import sys
import soundfile as sf
from kokoro_onnx import Kokoro

reply = sys.stdout
sys.stdout = sys.stderr   # stray library prints must not corrupt the protocol
kokoro = Kokoro(sys.argv[1], sys.argv[2])
for line in sys.stdin:
    try:
        req = json.loads(line)
        with open(req['text_path'], encoding='utf-8') as f:
            text = f.read()
        samples, rate = kokoro.create(text, voice=req['voice'], speed=1.0, lang=req['lang'])
        sf.write(req['wav_path'], samples, rate)
        out = {'ok': True}
    except Exception as e:
        out = {'ok': False, 'error': str(e)}
    reply.write(json.dumps(out) + '\n')
    reply.flush()
