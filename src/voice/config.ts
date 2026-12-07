import { z } from 'zod';
const flag = z.enum(['true', 'false']).transform((v) => v === 'true');
const optional = z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional());
const integer = (min: number, max: number, def: number) =>
  z.coerce.number().int().min(min).max(max).default(def);
export const voiceFields = {
  ENABLE_VOICE_REPLIES: flag.optional(),
  ENABLE_VOICE_INPUT: flag.default(false),
  VOICE_REPLY_MODE: z.enum(['text_only', 'match_input', 'always_voice']).default('match_input'),
  STT_PROVIDER: z.enum(['whisper-local', 'groq']).default('whisper-local'),
  TTS_PROVIDER: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(['piper', 'kokoro', 'edge', 'openai']).optional(),
  ),
  STT_FALLBACK_PROVIDER: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(['whisper-local', 'groq']).optional(),
  ),
  TTS_FALLBACK_PROVIDER: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(['piper', 'kokoro', 'edge', 'openai']).optional(),
  ),
  SPEECH_LOCAL_ONLY: flag.default(false),
  ALLOW_CLOUD_AUDIO_FALLBACK: flag.default(false),
  ALLOW_CLOUD_TEXT_FALLBACK: flag.default(false),
  STT_TIMEOUT_MS: integer(1000, 600000, 120000),
  TTS_TIMEOUT_MS: integer(1000, 300000, 60000),
  VOICE_JOB_TIMEOUT_MS: integer(5000, 1800000, 600000),
  WHISPER_EXECUTABLE: z.string().min(1).default('whisper-cli'),
  WHISPER_MODEL_PATH: optional,
  WHISPER_THREADS: integer(1, 16, 2),
  GROQ_STT_API_KEY: optional,
  GROQ_STT_MODEL: z
    .enum(['whisper-large-v3', 'whisper-large-v3-turbo'])
    .default('whisper-large-v3-turbo'),
  KOKORO_PYTHON: z.string().min(1).default('python3'),
  KOKORO_MODEL_DIR: optional,
  KOKORO_VOICE: z.enum(['bm_george', 'bm_daniel', 'bm_lewis', 'bm_fable']).default('bm_george'),
  KOKORO_SPEED: z.coerce.number().min(0.5).max(1.5).default(1),
  PIPER_EXECUTABLE: z.string().min(1).default('piper'),
  PIPER_MODEL_PATH: optional,
  PIPER_CONFIG_PATH: optional,
  PIPER_LENGTH_SCALE: z.coerce.number().min(0.5).max(2).default(1),
  EDGE_TTS_EXECUTABLE: z.string().min(1).default('edge-tts'),
  EDGE_TTS_RATE: z
    .string()
    .regex(/^[+-]\d{1,2}%$/)
    .default('+0%'),
  EDGE_TTS_PITCH: z
    .string()
    .regex(/^[+-]\d{1,2}Hz$/)
    .default('+0Hz'),
  FFMPEG_EXECUTABLE: z.string().min(1).default('ffmpeg'),
  FFPROBE_EXECUTABLE: z.string().min(1).default('ffprobe'),
  VOICE_MAX_INPUT_BYTES: integer(1024, 20000000, 19000000),
  VOICE_MAX_DURATION_SECONDS: integer(1, 1200, 600),
  VOICE_CHUNK_DURATION_SECONDS: integer(1, 300, 120),
  VOICE_WORKER_CONCURRENCY: integer(1, 4, 1),
  VOICE_QUEUE_LIMIT: integer(1, 100, 16),
  VOICE_TEMP_DIR: z.string().startsWith('/').default('/tmp/chief-audio'),
  VOICE_TEMP_RETENTION_SECONDS: integer(3600, 86400, 3600),
};
