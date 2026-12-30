#!/usr/bin/env bash
# Speaks each line of narration.tsv with Phonon (Gradium, Apache 2.0) through an Ollama server's
# OpenAI-style /v1/audio/speech. Writes 01.wav, 02.wav, … into the output folder.
# Usage: PHONON_URL=http://<host>:11434 docs/demo/voice.sh <out-dir> [voice]
set -euo pipefail
: "${PHONON_URL:?set PHONON_URL to the Ollama server that has phonon:latest}"
OUT="${1:?output folder}"; VOICE="${2:-Hugh}"
HERE="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$OUT"
i=0
grep -v '^#' "$HERE/narration.tsv" | while IFS=$'\t' read -r _caption spoken; do
  i=$((i + 1)); f="$OUT/$(printf '%02d' "$i").wav"
  body=$(python3 -c 'import json,sys; print(json.dumps({"model":"phonon:latest","voice":sys.argv[1],"input":sys.argv[2],"response_format":"wav"}))' "$VOICE" "$spoken")
  curl -sf --max-time 120 "$PHONON_URL/v1/audio/speech" -H 'Content-Type: application/json' -d "$body" -o "$f.raw.wav"
  ffmpeg -v error -y -i "$f.raw.wav" -af atempo=0.98 "$f" && rm "$f.raw.wav"   # 2% slower, as in the TTD handover
  printf '%s  %ss  %s\n' "$(basename "$f")" "$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$f")" "$spoken"
done
