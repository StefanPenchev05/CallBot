# Local Kokoro speech synthesis

CallBot supports the four British male stock voices in the sherpa-onnx Kokoro v1.0 bundle. The worker uses CPU inference, British English phonemisation and two inference threads. The personal Dot supplies the answer. Selecting a voice only changes its narration.

## Install on ARM64

Use Python 3.11 or 3.12 with a native ARM64 interpreter, FFmpeg with libopus, curl and tar with bzip2 support. On Ubuntu 24.04 install `python3-venv ffmpeg libgomp1 util-linux ca-certificates curl bzip2`. On Apple Silicon install Python and FFmpeg, for example with Homebrew. From the repository root:

```sh
mkdir -p .data/voices
python3 -m venv .data/voices/env
.data/voices/env/bin/python -m pip install sherpa-onnx==1.12.29 numpy==2.4.6
cd .data/voices
curl --fail --location --output kokoro.tar.bz2 https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_0.tar.bz2
echo '60703707bc05ccd48d60e1eb723f38b07d6e474795a0b6a588d7220400e0f7a4  kokoro.tar.bz2' | shasum -a 256 -c - && tar xjf kokoro.tar.bz2
```

On Linux the checksum command can also use `sha256sum -c -`. In a container install the optional Python environment inside that OS and mount the extracted model read-only. The main application image includes the worker script. Python and the weights are optional runtime dependencies.

## Configure after choosing a voice

Example for a future selection, using absolute paths visible to the app:

```dotenv
TTS_PROVIDER=kokoro
KOKORO_PYTHON=/absolute/path/to/.data/voices/env/bin/python
KOKORO_MODEL_DIR=/absolute/path/to/.data/voices/kokoro-multi-lang-v1_0
KOKORO_VOICE=bm_george
KOKORO_SPEED=0.95
SPEECH_LOCAL_ONLY=true
TTS_FALLBACK_PROVIDER=
```

`bm_george`, `bm_daniel`, `bm_lewis` and `bm_fable` are available. Kokoro accepts speed factors from 0.5 to 1.5. Piper uses the reciprocal length scale, so 0.80× corresponds to `PIPER_LENGTH_SCALE=1.25`. Choose Piper with `TTS_PROVIDER=piper` and its matching model and JSON paths.

Each request runs in a private temporary directory with the existing inference queue, input limit, timeout and cancellation. The Python process passes each narration part to Kokoro in one call so punctuation controls phrasing, then writes mono 24 kHz WAV. FFmpeg reads the input rate from the media header, applies EBU loudness normalisation targeting −18 LUFS and −2 dBTP, and encodes mono 48 kHz Ogg Opus at a nominal 48 kbit/s. This output path also covers Piper and explicitly selected Edge. The OpenAI speech adapter continues to return MP3. Both formats are accepted by Telegram. [Telegram sendVoice](https://core.telegram.org/bots/api#sendvoice)

The Kokoro weights and sherpa-onnx are Apache-2.0. Preserve the upstream notices and the separate licences for bundled components, including eSpeak NG. The Northern English Male Piper model card identifies the OpenSLR 83 dataset as CC BY-SA 4.0. The LJSpeech model card identifies its training dataset as public domain. The auditions use existing voice profiles and synthetic text. [Kokoro model card](https://huggingface.co/hexgrad/Kokoro-82M) · [sherpa-onnx models and speaker map](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/kokoro.html) · [sherpa-onnx source and licence](https://github.com/k2-fsa/sherpa-onnx) · [Northern English Male model card](https://huggingface.co/rhasspy/piper-voices/blob/main/en/en_GB/northern_english_male/medium/MODEL_CARD)
