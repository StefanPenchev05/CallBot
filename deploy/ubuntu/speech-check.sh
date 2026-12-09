#!/usr/bin/env bash
# Offline synthetic acceptance. Uses the same subprocess and media constraints as CallBot.
set -euo pipefail
cd "$(dirname "$0")/../.."
d=$(mktemp -d)
trap 'rm -f -- "$d/voice.wav" "$d/input.wav" "$d/result.txt" "$d/voice.ogg"; rmdir -- "$d"' EXIT
export OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1
bounded=(/usr/bin/prlimit --as=4294967296 --fsize=50000000 --core=0 --)
for speed in 0.85 0.95; do
  printf '%s\n' 'Synthetic readiness check. The test appointment begins at nine.' |
    /usr/bin/time -f "Kokoro $speed elapsed=%e peak_kib=%M" "${bounded[@]}" runtime/python/bin/python \
    scripts/kokoro.py runtime/models/kokoro-multi-lang-v1_0 bm_george "$speed" "$d/voice.wav"
  [[ $(ffprobe -v error -show_entries stream=sample_rate -of csv=p=0 "$d/voice.wav") == 24000 ]]
done
"${bounded[@]}" ffmpeg -v error -i "$d/voice.wav" -ar 16000 -ac 1 "$d/input.wav"
/usr/bin/time -f 'Whisper elapsed=%e peak_kib=%M' "${bounded[@]}" runtime/bin/whisper-cli \
  -t 2 -l en -m runtime/models/ggml-tiny.en.bin -f "$d/input.wav" -otxt -of "$d/result" >/dev/null
grep -Eiq 'appointment|begins at nine' "$d/result.txt"
"${bounded[@]}" ffmpeg -v error -i "$d/voice.wav" -ac 1 -c:a libopus -application voip \
  -ar 48000 -af loudnorm=I=-18:LRA=7:TP=-2 -b:a 48k -f ogg "$d/voice.ogg"
[[ $(ffprobe -v error -show_entries stream=codec_name -of csv=p=0 "$d/voice.ogg") == opus ]]
[[ $(ffprobe -v error -show_entries stream=sample_rate -of csv=p=0 "$d/voice.ogg") == 48000 ]]
stat -c 'Encoded Opus bytes=%s' "$d/voice.ogg"
