"""Local voice for VisionClaude: Kokoro-82M behind a tiny HTTP API.

    POST /tts     {"text": "...", "voice"?: "af_heart", "speed"?: 1.0}  -> 200 audio/mpeg
    GET  /health  {"ok": true, "voice": "af_heart"}

Usage: tts_server.py [--port 18791] [--voice af_heart] [--speed 1.0]
The default speed can be changed while running: write a number from 0.5 to 2.0 to
~/.claude/channels/visionclaude/voice-speed (or run the voice-speed script).
Needs: kokoro, lameenc, numpy. Listens on 127.0.0.1 only.
"""
from __future__ import annotations

import argparse
import json
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import lameenc
import numpy as np
from kokoro import KModel, KPipeline

SAMPLE_RATE = 24000
REPO = "hexgrad/Kokoro-82M"
SPEED_FILE = Path.home() / ".claude/channels/visionclaude/voice-speed"
VOICE_NAME = re.compile(r"^[a-z]{2}_[a-z]+$")

parser = argparse.ArgumentParser()
parser.add_argument("--port", type=int, default=18791)
parser.add_argument("--voice", default="af_heart")
parser.add_argument("--speed", type=float, default=1.0)
options = parser.parse_args()

model = KModel(repo_id=REPO).to("cpu").eval()
pipelines: dict[str, KPipeline] = {}
lock = threading.Lock()


def default_speed() -> float:
    """The saved speed, read for every reply so changes apply without a restart."""
    try:
        speed = float(SPEED_FILE.read_text())
    except (OSError, ValueError):
        return options.speed
    return speed if 0.5 <= speed <= 2.0 else options.speed


def synthesize(text: str, voice: str, speed: float) -> bytes:
    with lock:
        language = voice[0]
        if language not in pipelines:
            pipelines[language] = KPipeline(lang_code=language, repo_id=REPO, model=model)
        chunks = [result.audio.numpy() for result in pipelines[language](text, voice=voice, speed=speed) if result.audio is not None]
    samples = np.concatenate(chunks) if chunks else np.zeros(SAMPLE_RATE // 10, dtype=np.float32)
    pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype(np.int16)
    encoder = lameenc.Encoder()
    encoder.set_bit_rate(64)
    encoder.set_in_sample_rate(SAMPLE_RATE)
    encoder.set_channels(1)
    encoder.set_quality(2)
    encoder.silence()
    return bytes(encoder.encode(pcm.tobytes()) + encoder.flush())


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status: int, body: bytes, content_type: str):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self.reply(200, json.dumps({"ok": True, "voice": options.voice}).encode(), "application/json")
        else:
            self.reply(404, b"not found", "text/plain")

    def do_POST(self):
        if self.path != "/tts":
            self.reply(404, b"not found", "text/plain")
            return
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
            text = str(body.get("text", "")).strip()
            voice = str(body.get("voice") or options.voice)
            speed = float(body.get("speed") or default_speed())
            if not text or not VOICE_NAME.match(voice):
                self.reply(400, b"bad request", "text/plain")
                return
            self.reply(200, synthesize(text, voice, speed), "audio/mpeg")
        except Exception as error:  # the caller falls back to the phone's own voice
            self.reply(500, str(error).encode(), "text/plain")


synthesize("Ready.", options.voice, options.speed)
print(f"voice server ready on 127.0.0.1:{options.port} ({options.voice})", flush=True)
ThreadingHTTPServer(("127.0.0.1", options.port), Handler).serve_forever()
