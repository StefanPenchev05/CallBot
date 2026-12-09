#!/usr/bin/env bash
# Build inside a clean Ubuntu 24.04 ARM64 release tree as its unprivileged builder.
set -euo pipefail
cd "$(dirname "$0")/../.."
source /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 24.04 && $(uname -m) == aarch64 ]]
root=$PWD
mkdir -p runtime/{downloads,models,bin}
cache=$root/runtime/downloads
fetch() {
  local url=$1 file=$2 digest=$3
  if [[ ! -f $file ]]; then
    curl -fsSL --retry 3 "$url" -o "$file.part"
    mv "$file.part" "$file"
  fi
  echo "$digest  $file" | sha256sum -c -
}
fetch https://nodejs.org/dist/v24.15.0/node-v24.15.0-linux-arm64.tar.xz "$cache/node.tar.xz" f3d5a797b5d210ce8e2cb265544c8e482eaedcb8aa409a8b46da7e8595d0dda0
mkdir -p runtime/node
tar xJf "$cache/node.tar.xz" -C runtime/node --strip-components=1
export PATH="$root/runtime/node/bin:$PATH"
npm ci --include=dev
npm run build
npm prune --omit=dev
commit=a8d002cfd879315632a579e73f0148d06959de36
if [[ ! -d runtime/whisper/.git ]]; then
  git clone --branch v1.7.6 --depth 1 https://github.com/ggml-org/whisper.cpp runtime/whisper
fi
[[ $(git -C runtime/whisper rev-parse HEAD) == "$commit" ]]
cmake -S runtime/whisper -B runtime/whisper/build -DCMAKE_BUILD_TYPE=Release -DGGML_NATIVE=OFF -DGGML_CUDA=OFF -DBUILD_SHARED_LIBS=OFF
cmake --build runtime/whisper/build --target whisper-cli -j2
install -m 755 runtime/whisper/build/bin/whisper-cli runtime/bin/
fetch https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny.en.bin runtime/models/ggml-tiny.en.bin 921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f
fetch https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_0.tar.bz2 "$cache/kokoro.tar.bz2" 60703707bc05ccd48d60e1eb723f38b07d6e474795a0b6a588d7220400e0f7a4
tar xjf "$cache/kokoro.tar.bz2" -C runtime/models
python3.12 -m venv runtime/python
runtime/python/bin/pip install --only-binary=:all: --require-hashes -r deploy/ubuntu/wheels.txt
fetch https://github.com/openai/tunnel-client/releases/download/v0.0.22/tunnel-client-v0.0.22-linux-arm64.zip "$cache/tunnel.zip" cc2a577822ff9496ceca7e4e1d414f6e217f4a3bbd3e2e0a10773b5656f21661
unzip -o "$cache/tunnel.zip" -d runtime/tunnel
client=$(find "$root/runtime/tunnel" -type f -name tunnel-client -print -quit)
test -x "$client"
ln -sfn "$client" runtime/bin/tunnel-client
runtime/bin/tunnel-client --version
