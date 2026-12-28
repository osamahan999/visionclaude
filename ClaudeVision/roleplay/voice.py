"""Expressive voice for the role play page, on the PC's own graphics card.

Orpheus writes sound codes through llama-server; the SNAC decoder turns them into sound.
Listens on this computer only and logs no words. Leaves the card's memory after 10 idle minutes.
"""

import io
import json
import re
import subprocess
import sys
import threading
import time
import urllib.request
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import onnxruntime

FOLDER = Path(sys.argv[1] if len(sys.argv) > 1 else r"E:\abl\orpheus")
PORT, MODEL_PORT = 8791, 8797
PAGE = "http://localhost:8799"
SAMPLE_RATE = 24_000
VOICES = ("tara", "leah", "jess", "mia", "zoe", "leo", "dan", "zac")
# The sounds it was trained on, and other words for them
SOUNDS = {
    "laugh": "laugh|giggle|cackle", "chuckle": "chuckle|snicker", "sigh": "sigh|exhale|breathe", "gasp": "gasp|inhale|pant",
    "groan": "groan|moan|grunt|growl|whimper|scream", "cough": "cough|clears", "sniffle": "sniff|sob|cr(?:y|ies)", "yawn": "yawn",
}
START, BEGIN_TEXT, END_TEXT, END_TURN = 128_259, 128_000, 128_009, 128_260
FIRST_CODE = 128_266
MODEL_URL = f"http://127.0.0.1:{MODEL_PORT}"

decoder = onnxruntime.InferenceSession(str(FOLDER / "models" / "snac_decoder.onnx"), providers=["CPUExecutionProvider"])
one_at_a_time = threading.Lock()


def speakable(text: str) -> str:
    def sound(match: re.Match) -> str:
        words = match.group(1).lower()
        return next((f"<{tag}>" for tag, pattern in SOUNDS.items() if re.search(pattern, words)), "")
    return re.sub(r"\s+", " ", re.sub(r"[\[<*]([^\]>*]{1,40})[\]>*]", sound, text)).strip()


def codes_for(text: str, voice: str) -> list[int]:
    body = {
        "prompt": [START, BEGIN_TEXT, f"{voice}: {text}", END_TEXT, END_TURN],
        "n_predict": min(3000, 300 + 12 * len(text)), "temperature": 0.6, "top_p": 0.9, "top_k": 40, "min_p": 0,
        "repeat_penalty": 1.1, "repeat_last_n": 256, "return_tokens": True, "cache_prompt": False,
    }
    request = urllib.request.Request(f"{MODEL_URL}/completion", json.dumps(body).encode(), {"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=120) as response:
        tokens = json.load(response)["tokens"]
    codes = [token - FIRST_CODE for token in tokens if token >= FIRST_CODE]
    return codes[: len(codes) // 7 * 7]


def sound_from(codes: list[int]) -> bytes:
    frames = np.array(codes, dtype=np.int64).reshape(-1, 7) - np.arange(7) * 4096
    if ((frames < 0) | (frames > 4095)).any():
        raise ValueError("broken sound codes")
    layers = [frames[:, [0]], frames[:, [1, 4]], frames[:, [2, 3, 5, 6]]]
    inputs = {spec.name: layer.reshape(1, -1) for spec, layer in zip(decoder.get_inputs(), layers)}
    samples = decoder.run(None, inputs)[0].reshape(-1)
    file = io.BytesIO()
    with wave.open(file, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(SAMPLE_RATE)
        out.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
    return file.getvalue()


def speak(text: str, voice: str) -> bytes:
    with one_at_a_time:
        for _ in range(3):
            try:
                codes = codes_for(text, voice)
                if codes:
                    return sound_from(codes)
            except ValueError:
                pass
    raise RuntimeError("no sound")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status: int, body: bytes = b"", kind: str = "text/plain"):
        self.send_response(status)
        self.send_header("Access-Control-Allow-Origin", PAGE)
        self.send_header("Access-Control-Allow-Headers", "content-type")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.reply(204)

    def do_GET(self):
        self.reply(200, json.dumps(VOICES).encode(), "application/json")

    def do_POST(self):
        if self.headers.get("Origin") != PAGE:
            return self.reply(403)
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
            text = speakable(str(body.get("text", "")))[:1000]
            voice = body.get("voice") if body.get("voice") in VOICES else VOICES[0]
            if not re.search(r"\w", text):
                return self.reply(204)
            started = time.time()
            sound = speak(text, voice)
            print(f"voice: {(len(sound) - 44) / 2 / SAMPLE_RATE:.1f}s of speech in {time.time() - started:.1f}s", flush=True)
            self.reply(200, sound, "audio/wav")
        except ConnectionError:
            pass
        except Exception as error:
            print(f"voice failed: {type(error).__name__}", flush=True)
            self.reply(500)


if __name__ == "__main__":
    model = subprocess.Popen([
        str(FOLDER / "llama" / "llama-server.exe"), "--model", str(FOLDER / "models" / "orpheus-3b-0.1-ft-q4_k_m.gguf"),
        "--host", "127.0.0.1", "--port", str(MODEL_PORT), "--n-gpu-layers", "99", "--ctx-size", "4096", "--parallel", "1",
        "--sleep-idle-seconds", "600", "--no-webui",
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
    finally:
        model.terminate()
