#!/bin/bash
# Sets up what VisionClaude and the role play page run on the home server. Safe to run again.
# The two speech programs start on the first request and leave memory after 10 idle minutes.
set -euo pipefail
units=~/.config/systemd/user
channel=~/visionclaude/ClaudeVision/channel
python=~/voice/venv/bin/python
bun=~/dungeonmasta/tools/node/bin/bun
mkdir -p "$units"

on_demand() { # name, public port, inner port, description, command
  cat > "$units/$1.socket" <<UNIT
[Unit]
Description=$4

[Socket]
ListenStream=127.0.0.1:$2

[Install]
WantedBy=sockets.target
UNIT
  cat > "$units/$1.service" <<UNIT
[Unit]
Description=$4, until it is idle
Requires=$1-worker.service
After=$1-worker.service

[Service]
ExecStart=/usr/lib/systemd/systemd-socket-proxyd --exit-idle-time=10min 127.0.0.1:$3
UNIT
  cat > "$units/$1-worker.service" <<UNIT
[Unit]
Description=$4 (the program itself)
StopWhenUnneeded=true

[Service]
Environment=OMP_NUM_THREADS=16
ExecStart=$5
ExecStartPost=/bin/sh -c 'for i in \$(seq 240); do curl -sf http://127.0.0.1:$3/health > /dev/null && exit 0; sleep 0.25; done; exit 1'
UNIT
}

on_demand visionclaude-stt 8863 8864 "VisionClaude speech recognition" \
  "$python $HOME/voice/whisper_server.py --host 127.0.0.1 --port 8864 --device cpu --compute int8 --model $HOME/voice/models/faster-whisper-large-v3-turbo"
on_demand visionclaude-tts 18791 18792 "VisionClaude local voice" \
  "$python $channel/tts_server.py --port 18792 --voice af_heart"

cat > "$units/roleplay-model.service" <<UNIT
[Unit]
Description=Model for the role play page (this machine only, leaves memory after 10 idle minutes)

[Service]
ExecStart=$HOME/llama.cpp/build/bin/llama-server --host 127.0.0.1 --port 8796 --alias artemis-31b --model $HOME/models/artemis-31b-v1.2-heretic/Artemis-31B-v1.2-heretic.Q4_K_M.gguf --n-gpu-layers 99 --flash-attn on --jinja --ctx-size 16384 --parallel 1 --api-key-file $HOME/models/llama-api-key --sleep-idle-seconds 600
Restart=on-failure

[Install]
WantedBy=default.target
UNIT
cat > "$units/roleplay.service" <<UNIT
[Unit]
Description=Role play page (reached through an SSH tunnel)

[Service]
Environment=VISIONCLAUDE_LOCAL_URL=http://127.0.0.1:8796/v1 VISIONCLAUDE_LOCAL_MODEL=artemis-31b
ExecStart=$bun $HOME/visionclaude/ClaudeVision/roleplay/server.ts
Restart=on-failure

[Install]
WantedBy=default.target
UNIT

systemctl --user daemon-reload
for name in visionclaude-stt visionclaude-tts; do
  systemctl --user disable -q "$name.service" 2> /dev/null || true
  systemctl --user stop "$name.service"
  systemctl --user enable -q --now "$name.socket"
done
systemctl --user enable -q --now roleplay-model roleplay
