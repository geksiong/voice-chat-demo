#!/usr/bin/env bash
# Starts llama.cpp (Qwen3.6-35B-A3B, Vulkan) on :8080 via calamansi, detached.
# Stop: calamansi stop llama-voice   Logs: calamansi logs llama-voice -f
# Extra llama-server flags can be appended, e.g. scripts/start-llm.sh -c 32768
set -euo pipefail
MODEL="${LLM_MODEL:-/data/huggingface/hub/models--unsloth--Qwen3.6-35B-A3B-MTP-GGUF/snapshots/5bc3e238d916f48a861bac2f8a1990a0e9b7e98d/Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf}"
CALAMANSI="${CALAMANSI:-$HOME/projects/calamansi/.venv/bin/calamansi}"
# --reasoning off: thinking adds seconds of silence before the first spoken word.
# MTP speculative decoding with 1 draft token. Benchmark on the Radeon 890M (temperature 0, 10 Mandarin + 10 English
#   + 5 Cantonese/Sichuanese prompts, 2 runs each): 24.5 / 26.1 / 22.4 tok/s vs 22.2 / 22.2 / 22.3 without MTP
#   (+10% / +17% / +1%). 2 draft tokens: +4% / +13% / -11%. 3 (llama.cpp's default): -5% / -1% / -36%.
# -np 2: one slot for the live turn, one spare so a barge-in retry never queues behind an aborted reply.
# LLM_MTP_DRAFT=N sets the draft length; 0 disables MTP. (Appending "--spec-type none" does NOT disable it:
# llama.cpp combines repeated --spec-type values.)
MTP_DRAFT="${LLM_MTP_DRAFT:-1}"
MTP_ARGS=()
if [ "$MTP_DRAFT" != 0 ]; then MTP_ARGS=(--spec-type draft-mtp --spec-draft-n-max "$MTP_DRAFT"); fi
exec "$CALAMANSI" serve -d --wait-timeout 600 --version "${LLAMACPP_VERSION:-b12633}" --variant vulkan \
  --name llama-voice --host 127.0.0.1 --port 8080 \
  llamacpp -m "$MODEL" -ngl 99 -fa on -c 16384 -np 2 --no-mmproj --reasoning off --jinja \
  "${MTP_ARGS[@]}" "$@"
