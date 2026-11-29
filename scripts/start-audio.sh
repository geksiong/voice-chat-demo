#!/usr/bin/env bash
# Starts audio.cpp (Qwen3-ASR + Qwen3-TTS CustomVoice) on :8081 via calamansi, detached.
# Stop: calamansi stop audiocpp-voice   Logs: calamansi logs audiocpp-voice -f
set -euo pipefail
CONFIG="$(cd "$(dirname "$0")/.." && pwd)/backend/audiocpp-server.json"
CALAMANSI="${CALAMANSI:-$HOME/projects/calamansi/.venv/bin/calamansi}"
exec "$CALAMANSI" serve -d --version "${AUDIOCPP_VERSION:-v0.9.6}" --variant vulkan --name audiocpp-voice --host 127.0.0.1 --port 8081 \
  audiocpp --config "$CONFIG" --backend vulkan --no-ui --log
