import { setTimeout as delay } from 'node:timers/promises';
import { readFile, writeFile, access, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { normalizeSpeech } from './normalize.js';
import { join } from 'node:path';
import type { Env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { AppError } from '../utils/errors.js';
import { createOpenAI } from '../ai/openai.client.js';
import { VoiceService } from '../ai/voice.service.js';
import { InferencePool } from './inference.js';
import { workspace, run, wav } from './audio.js';
export interface Transcript {
  text: string;
  provider: string;
  language: 'en';
  milliseconds: number;
}
export interface Speech {
  audio: Buffer;
  provider: string;
  mime: 'audio/mpeg' | 'audio/ogg';
  milliseconds: number;
}
export interface Recognition {
  transcribe(pcm: Buffer, signal: AbortSignal, originalOgg?: Buffer): Promise<Transcript>;
}
export type SpeechStage = 'kokoro_init' | 'synthesis' | 'encoding';
export interface Synthesis {
  synthesize(
    text: string,
    signal: AbortSignal,
    stage?: (stage: SpeechStage) => void,
  ): Promise<Speech>;
}
async function boundedFile(path: string, limit: number) {
  if ((await stat(path)).size > limit) throw new AppError('SPEECH_OUTPUT_TOO_LARGE');
  return readFile(path);
}
async function attempt<T>(
  pool: InferencePool,
  primary: string,
  alternative: string | undefined,
  signal: AbortSignal,
  timeout: number,
  invoke: (id: string, s: AbortSignal) => Promise<T>,
) {
  for (const id of [primary, alternative]) {
    if (!id) break;
    signal.throwIfAborted();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    try {
      return await pool.run(deadline, () => invoke(id, deadline));
    } catch (error) {
      signal.throwIfAborted();
      logger.warn(
        { provider: id, fallback: !!alternative && id !== alternative },
        'Speech provider attempt failed',
      );
      if (!alternative || id === alternative) {
        if (deadline.aborted) throw new AppError('SPEECH_TIMEOUT');
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
          throw new AppError('SPEECH_MODEL_UNAVAILABLE');
        throw error instanceof AppError ? error : new AppError('SPEECH_PROVIDER_FAILED');
      }
    }
  }
  throw new AppError('SPEECH_PROVIDER_FAILED');
}
export function createSpeech(
  env: Env,
  pool = new InferencePool(env.VOICE_WORKER_CONCURRENCY),
): Recognition & Synthesis {
  return {
    transcribe: (pcm, signal, originalOgg) =>
      attempt(
        pool,
        env.STT_PROVIDER,
        env.STT_FALLBACK_PROVIDER,
        signal,
        env.STT_TIMEOUT_MS,
        async (provider, s) => {
          const start = Date.now();
          const texts: string[] = [];
          const step = env.VOICE_CHUNK_DURATION_SECONDS * 32000;
          for (let i = 0; i < pcm.length; i += step) {
            const chunk = wav(pcm.subarray(i, i + step));
            let text: string;
            if (provider === 'groq') {
              const form = new FormData();
              form.set('model', env.GROQ_STT_MODEL);
              form.set('language', 'en');
              const original =
                pcm.length <= step && originalOgg && originalOgg.length <= env.VOICE_MAX_INPUT_BYTES
                  ? originalOgg
                  : undefined;
              form.set(
                'file',
                new Blob([new Uint8Array(original ?? chunk)], {
                  type: original ? 'audio/ogg' : 'audio/wav',
                }),
                original ? 'speech.ogg' : 'speech.wav',
              );
              const submit = () =>
                fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
                  method: 'POST',
                  headers: { Authorization: 'Bearer ' + env.GROQ_STT_API_KEY },
                  body: form,
                  signal: s,
                  redirect: 'error',
                });
              let r = await submit();
              for (let retry = 0; retry < 2 && (r.status === 429 || r.status === 503); retry++) {
                const hint = r.headers.get('retry-after');
                if (r.status === 429 && !hint) break;
                const advised =
                  hint === null
                    ? 0
                    : /^\d+(?:\.\d+)?$/.test(hint)
                      ? Number(hint) * 1000
                      : Date.parse(hint) - Date.now();
                if (!Number.isFinite(advised) || advised > 5000) break;
                await r.body?.cancel();
                await delay(Math.max(500 * 2 ** retry, advised), undefined, { signal: s });
                r = await submit();
              }
              if (!r.ok)
                throw new AppError(
                  r.status === 429
                    ? 'SPEECH_RATE_LIMITED'
                    : r.status === 401
                      ? 'SPEECH_ACCESS_DENIED'
                      : 'SPEECH_PROVIDER_FAILED',
                );
              text = (await r.json()).text;
            } else
              text = await workspace(env, async (dir) => {
                await access(env.WHISPER_MODEL_PATH!);
                const path = join(dir, 'speech.wav');
                await writeFile(path, chunk, { mode: 0o600 });
                const out = join(dir, 'result');
                await run(
                  env.WHISPER_EXECUTABLE,
                  [
                    '-m',
                    env.WHISPER_MODEL_PATH!,
                    '-f',
                    path,
                    '-l',
                    'en',
                    '-t',
                    String(env.WHISPER_THREADS),
                    '-otxt',
                    '-of',
                    out,
                  ],
                  Buffer.alloc(0),
                  100000,
                  s,
                );
                return (await boundedFile(out + '.txt', 64000)).toString();
              });
            if (typeof text !== 'string') throw new AppError('INVALID_TRANSCRIPT');
            texts.push(text.trim());
          }
          const text = texts.join(' ').trim();
          if (!text || text.length > 8000) throw new AppError('INVALID_TRANSCRIPT');
          return { text, provider, language: 'en' as const, milliseconds: Date.now() - start };
        },
      ),
    synthesize: (text, signal, stage) =>
      attempt(
        pool,
        env.TTS_PROVIDER ?? env.VOICE_PROVIDER,
        env.TTS_FALLBACK_PROVIDER,
        signal,
        env.TTS_TIMEOUT_MS,
        async (provider, s) => {
          text = text.trim();
          const start = Date.now();
          if (!text || text.length > 4000) throw new AppError('INVALID_SPEECH_TEXT');
          let audio: Buffer;
          if (provider === 'openai')
            audio = await new VoiceService(
              createOpenAI(env),
              env.OPENAI_TTS_MODEL!,
              env.OPENAI_TTS_VOICE!,
            ).generate(text, s);
          else
            audio = await workspace(env, async (dir) => {
              const file = join(dir, provider === 'edge' ? 'speech.mp3' : 'speech.wav');
              const input = Buffer.from(text);
              if (provider === 'edge') {
                await run(
                  env.EDGE_TTS_EXECUTABLE,
                  [
                    '--voice',
                    env.EDGE_TTS_VOICE!,
                    '--rate=' + env.EDGE_TTS_RATE,
                    '--pitch=' + env.EDGE_TTS_PITCH,
                    '--file',
                    '/dev/stdin',
                    '--write-media',
                    file,
                  ],
                  input,
                  4096,
                  s,
                );
              } else if (provider === 'kokoro') {
                stage?.('kokoro_init');
                await run(
                  env.KOKORO_PYTHON,
                  [
                    fileURLToPath(new URL('../../scripts/kokoro.py', import.meta.url)),
                    env.KOKORO_MODEL_DIR!,
                    env.KOKORO_VOICE,
                    String(env.KOKORO_SPEED),
                    file,
                    ...(stage ? ['--report-ready'] : []),
                  ],
                  input,
                  4096,
                  s,
                  stage
                    ? (chunk) => {
                        if (chunk.length === 1 && chunk[0] === 1) stage('synthesis');
                      }
                    : undefined,
                );
              } else {
                await access(env.PIPER_MODEL_PATH!);
                const config = env.PIPER_CONFIG_PATH ?? env.PIPER_MODEL_PATH + '.json';
                await access(config);
                await run(
                  env.PIPER_EXECUTABLE,
                  [
                    '--model',
                    env.PIPER_MODEL_PATH!,
                    '--config',
                    config,
                    '--length-scale',
                    String(env.PIPER_LENGTH_SCALE),
                    '-f',
                    file,
                  ],
                  input,
                  32000,
                  s,
                );
              }
              const bytes = await boundedFile(file, 49000000);
              stage?.('encoding');
              return run(
                env.FFMPEG_EXECUTABLE,
                [
                  '-v',
                  'error',
                  '-protocol_whitelist',
                  'pipe',
                  '-f',
                  provider === 'edge' ? 'mp3' : 'wav',
                  '-i',
                  'pipe:0',
                  '-ac',
                  '1',
                  '-codec:a',
                  'libopus',
                  '-application',
                  'voip',
                  '-ar',
                  '48000',
                  '-af',
                  'loudnorm=I=-18:LRA=7:TP=-2',
                  '-b:a',
                  '48k',
                  '-f',
                  'ogg',
                  'pipe:1',
                ],
                bytes,
                19000000,
                s,
              );
            });
          return {
            audio,
            provider,
            mime: provider === 'openai' ? ('audio/mpeg' as const) : ('audio/ogg' as const),
            milliseconds: Date.now() - start,
          };
        },
      ),
  };
}
export function spokenCommand(text: string) {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, '');
  switch (normalized) {
    case 'end the briefing':
    case 'end this conversation':
      return 'end';
    case 'start a new conversation':
      return 'new';
    case 'cancel the current request':
    case 'stop speaking':
      return 'cancel';
    case 'stop':
    case 'end':
      return 'clarify';
  }
}
export function spokenParts(text: string) {
  const words = normalizeSpeech(text);
  const parts: string[] = [];
  let part = '';
  for (const sentence of words.split(/(?<=[.!?])\s+|\n+/)) {
    if (part && part.length + sentence.length > 1600) {
      parts.push(part.trim());
      part = '';
    }
    // Normalising long URLs or numbers can expand a single sentence past the CLI limit.
    for (const word of sentence.split(/\s+/)) {
      if (part && part.length + word.length > 1600) {
        parts.push(part.trim());
        part = '';
      }
      part += word + ' ';
    }
  }
  if (part.trim()) parts.push(part.trim());
  return parts;
}
