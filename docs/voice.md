# Two-way Telegram voice messages

## Choose providers

Set `ENABLE_VOICE_INPUT=true` to accept owner voice notes and audio attachments. Both typed and transcribed turns use the same turn responder and MongoDB session. The speech worker receives its transport and responder independently. Dot mode uses the personal Dot bridge. Choosing `ASSISTANT_MODE=explicit-fallback` routes turns to a standalone provider for testing or independent use. The session has no elapsed-time limit. [Connecting Chief](dot.md) Choose speech recognition and synthesis separately in [.env.example](../.env.example).

| Provider | Required settings and behavior |
| --- | --- |
| Whisper.cpp | `STT_PROVIDER=whisper-local`, `WHISPER_MODEL_PATH`. Chief invokes the configured CPU CLI for each chunk using 16 kHz mono PCM WAV and English recognition. |
| Groq | `STT_PROVIDER=groq`, `GROQ_STT_API_KEY`, and `GROQ_STT_MODEL`. Chief uploads bounded audio as multipart data. A verified short Ogg recording can be uploaded directly. Other inputs use normalized WAV chunks. Supported models are whisper-large-v3 and whisper-large-v3-turbo. |
| Kokoro-82M | Local CPU synthesis with four British male voices and configurable speed. [Installation and configuration](kokoro.md) |
| Piper | `TTS_PROVIDER=piper`, `PIPER_MODEL_PATH`, and its matching JSON config. Length scale controls speaking speed. Inference is local. |
| Edge TTS | `TTS_PROVIDER=edge`. Install the CLI and select an English voice from `edge-tts --list-voices`. Rate and pitch are configurable. The voice catalog, availability and usage limits depend on the external service. |
| OpenAI | `TTS_PROVIDER=openai`, `OPENAI_API_KEY`, `OPENAI_TTS_MODEL`, `OPENAI_TTS_VOICE`. Existing OpenAI briefing configurations continue to select this adapter. Speech credentials are independent of reasoning. |

A local Whisper and Piper installation can use Groq reasoning. A local Ollama reasoner can use Groq transcription and Edge synthesis. Choose `SPEECH_LOCAL_ONLY=true` to require local speech providers. Reasoning still receives transcripts and tool context at the configured reasoning destination. Telegram transports both directions. Set `ENABLE_VOICE_REPLIES=false` for transcription with written replies only.

Fallback destinations default to empty. Set `STT_FALLBACK_PROVIDER` or `TTS_FALLBACK_PROVIDER` to opt in. A cloud fallback additionally requires the corresponding `ALLOW_CLOUD_AUDIO_FALLBACK` or `ALLOW_CLOUD_TEXT_FALLBACK` grant. Cloud speech is subject to account quotas and billing. Provider selection never starts a model download. [Groq transcription API](https://console.groq.com/docs/speech-to-text)

## Processing, storage and recovery

The authenticated handler reserves a bounded slot in MongoDB and wakes a BullMQ worker. Jobs are identified by owner and Telegram message ID. A periodic worker wake recovers a queued record if the process stopped between database insertion and queue notification. One worker consumes admitted turns in Telegram message-ID order. `VOICE_WORKER_CONCURRENCY` controls shared speech inference capacity, including scheduled briefings. Increasing it can load multiple models. Use one backend replica.

FFprobe inspects the audio stream. FFmpeg reads from a pipe with restricted protocols and formats. Actual download bytes and decoded sample count are bounded separately. Telegram's hosted Bot API documents a 20 MB download limit and supports MP3 in sendVoice. Chief defaults to 19,000,000 input bytes and 600 seconds per attachment. A long conversation can contain many such turns. Chunk boundaries are contiguous and can divide a word. [Telegram getFile](https://core.telegram.org/bots/api#getfile) · [Telegram sendVoice](https://core.telegram.org/bots/api#sendvoice)

The worker persists interim transcripts and records the assistant's answer through Phase 1. Retries reuse persisted results. It synthesizes the stored answer and sends numbered parts. An ambiguous Telegram send becomes `delivery_unknown` and is held for inspection. Synthesis failure can fall back to the full written answer. Successful briefing text remains acknowledged while synthesis is retried independently. Operator-visible job metadata includes durations, provider IDs, attempts and terminal state. Terminal jobs release their slots and expire after seven days. The recovery worker can retry interrupted work before terminal cleanup. Crashes between a provider returning and a database checkpoint can repeat that provider call.

Chief keeps raw audio transient. Each local CLI job uses a private randomized directory under `VOICE_TEMP_DIR`. The process removes it on exit from the operation. Recovery sweeps old matching directories. Restrict the root directory to the app user with mode 0700. Message retention, rolling summaries, legacy history and backups follow the existing Phase 1 policy. The Redis ingress queue can temporarily hold the original Telegram update from polling or webhook delivery. The dedicated voice queue carries wake signals. It does not carry media or transcripts.

`/voice` switches to spoken replies, `/text` selects written replies and `/transcript` toggles accompanying answer text. Initial mode is `match_input`. For immediate interruption use `/cancel`, `/new` or `/end`. These invalidate earlier queued turns and abort active local work. Recorded commands are recognized after transcription, in turn order. “Stop speaking” applies to pending speech. Telegram controls playback of audio already sent. In-flight network sends can complete across a cancellation boundary.

## Ubuntu ARM64 installation

Install Node.js 22.13 or later and run the existing MongoDB/Redis setup. The following example pins the recognition build and model revisions. Install into an account-owned directory, then run Chief with read access to models. FFmpeg, FFprobe, and util-linux are included in the Docker runtime image. The example uses a Python virtual environment for optional synthesis CLIs.

```bash
sudo apt-get update
sudo apt-get install -y build-essential cmake git curl ffmpeg util-linux python3-venv
mkdir -p "$HOME/chief-speech/models"
cd "$HOME/chief-speech"
git clone --branch v1.7.6 --depth 1 https://github.com/ggml-org/whisper.cpp
cmake -S whisper.cpp -B whisper.cpp/build -DGGML_NATIVE=OFF -DGGML_CUDA=OFF
cmake --build whisper.cpp/build --target whisper-cli -j2
curl -fL https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny.en.bin -o models/ggml-tiny.en.bin
python3 -m venv venv
venv/bin/pip install piper-tts==1.9.0
voice_base=https://huggingface.co/rhasspy/piper-voices/resolve/a6a610ca99eea18a5730d7db5b46ad129b80d5ac/en/en_US/ljspeech/medium
for file in en_US-ljspeech-medium.onnx en_US-ljspeech-medium.onnx.json MODEL_CARD; do
  curl -fL "$voice_base/$file" -o "models/$file"
done
# Optional network synthesis
venv/bin/pip install edge-tts==7.4.2
venv/bin/edge-tts --list-voices
```

Set absolute paths in your .env for `WHISPER_EXECUTABLE` (build/bin/whisper-cli), `WHISPER_MODEL_PATH`, `PIPER_EXECUTABLE` (venv/bin/piper), and `PIPER_MODEL_PATH`. Keep the Whisper build's shared libraries with the executable. Install local tools inside the runtime OS or a derived container image with compatible shared libraries. Mount persistent models read-only and use a writable private temporary directory. The US English LJSpeech model card identifies the training dataset as public domain. Review the selected model card and distribution terms separately from the Piper engine's GPL license. [Piper](https://github.com/OHF-Voice/piper1-gpl) · [Voice model card](https://huggingface.co/rhasspy/piper-voices/blob/a6a610ca99eea18a5730d7db5b46ad129b80d5ac/en/en_US/ljspeech/medium/MODEL_CARD)

Start with two Whisper threads and one inference slot. At 16 kHz, decoding ten minutes of mono 16-bit audio uses 19.2 MB for the PCM buffer alone. Allow additional memory for models, FFmpeg and concurrent buffer copies. Linux subprocesses have a 4 GiB virtual-address ceiling and a 50 MB file-size ceiling. Use a container or systemd memory limit for the full backend. Model latency and peak resident memory need measurement on the target VM. For an optional ARM64 container build, run `docker buildx build --platform linux/arm64 --load -t chief:arm64 .`.

## Local acceptance

1. From the repository run `npm ci` and `docker compose up -d --wait`. Configure Telegram, one reasoning provider and the speech providers. Run `npm run smoke -- --local-only`, then `npm run dev`.
2. In the owner's private chat send `/start`, `/status`, then `/voice`. Check the provider selections and local executable/model availability. Enable `/transcript` to compare the spoken and written answer.
3. Record “Chief, what is the current status of my GitHub repositories?” Check that the spoken answer reflects the available read-only source. Ask “Which issue should I work on first?” by voice, then send a written follow-up.
4. Record the ID from `/session`. Restart Chief with the same databases and ask about the earlier conversation. Confirm the ID remains the same.
5. Say “End this conversation.” Verify closure using `/session`. Send a new turn and confirm the new ID. Send `/brief` with `ENABLE_VOICE_BRIEFINGS=true`, then ask a voice question about the delivered briefing.
6. In a test configuration make the local STT executable unavailable. Confirm the owner receives a retry/use-text message. Restore STT, make TTS unavailable with fallback disabled, then verify the answer arrives in text exactly once in normal operation. Restore settings.
7. Send a long recording followed by `/cancel` or `/new` while transcription is running. Check that the earlier turn cannot send a fresh reply into the new session.
