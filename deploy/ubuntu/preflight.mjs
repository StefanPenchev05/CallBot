import process from 'node:process';
import { URL } from 'node:url';
import { parseEnv } from '../../dist/config/env.js';
import { access, constants } from 'node:fs/promises';

// Emit only a fixed failure message. Schema diagnostics can include private configuration.
try {
  const e = parseEnv(process.env);
  if (
    e.NODE_ENV !== 'production' ||
    e.ASSISTANT_MODE !== 'dot' ||
    !e.ENABLE_DOT_MCP ||
    e.TELEGRAM_MODE !== 'polling' ||
    !e.DOT_CALLBACK_ORIGIN ||
    e.DOT_MCP_TLS_DIR !== '/run/chief-mcp' ||
    !e.DOT_MCP_LOCAL_PORT ||
    e.PORT !== 3035 ||
    !e.SPEECH_LOCAL_ONLY ||
    !e.ENABLE_VOICE_INPUT ||
    !e.ENABLE_VOICE_REPLIES ||
    e.STT_PROVIDER !== 'whisper-local' ||
    e.TTS_PROVIDER !== 'kokoro' ||
    e.STT_FALLBACK_PROVIDER ||
    e.TTS_FALLBACK_PROVIDER ||
    e.ENABLE_WHATSAPP ||
    e.ENABLE_MOCK_EVENTS ||
    e.VOICE_WORKER_CONCURRENCY !== 1
  )
    throw Error();
  for (const uri of [e.REDIS_URL, e.MONGODB_URI]) {
    const u = new URL(uri);
    if (u.hostname !== '127.0.0.1' || !u.password) throw Error();
  }
  for (const exe of [
    e.WHISPER_EXECUTABLE,
    e.KOKORO_PYTHON,
    e.FFMPEG_EXECUTABLE,
    e.FFPROBE_EXECUTABLE,
  ])
    await access(exe, constants.X_OK);
  for (const file of [
    'model.onnx',
    'voices.bin',
    'tokens.txt',
    'lexicon-gb-en.txt',
    'espeak-ng-data',
  ])
    await access(e.KOKORO_MODEL_DIR + '/' + file, constants.R_OK);
  await access(e.WHISPER_MODEL_PATH, constants.R_OK);
} catch {
  process.stderr.write('CallBot production profile or asset preflight failed\n');
  process.exitCode = 1;
}
