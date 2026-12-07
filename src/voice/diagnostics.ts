import mongoose, { type mongo } from 'mongoose';
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, delimiter } from 'node:path';
import type { Env } from '../config/env.js';
export async function speechReadiness(env: Env) {
  const items: Record<string, [string, boolean]> = {};
  const tts = [env.TTS_PROVIDER ?? env.VOICE_PROVIDER, env.TTS_FALLBACK_PROVIDER];
  const stt = [env.STT_PROVIDER, env.STT_FALLBACK_PROVIDER];
  if (env.ENABLE_VOICE_INPUT) {
    items.ffprobe = [env.FFPROBE_EXECUTABLE, true];
    items.ffmpeg = [env.FFMPEG_EXECUTABLE, true];
    if (stt.includes('whisper-local')) {
      items.whisper = [env.WHISPER_EXECUTABLE, true];
      items.whisperModel = [env.WHISPER_MODEL_PATH!, false];
    }
  }
  if (env.ENABLE_VOICE_BRIEFINGS || env.ENABLE_VOICE_REPLIES) {
    if (tts.includes('kokoro')) {
      items.ffmpeg = [env.FFMPEG_EXECUTABLE, true];
      items.kokoroPython = [env.KOKORO_PYTHON, true];
      for (const file of ['model.onnx', 'voices.bin', 'tokens.txt', 'lexicon-gb-en.txt', 'espeak-ng-data/phontab']) {
        items['kokoro/' + file] = [join(env.KOKORO_MODEL_DIR!, file), false];
      }
    }
    if (tts.includes('piper')) {
      items.ffmpeg = [env.FFMPEG_EXECUTABLE, true];
      items.piper = [env.PIPER_EXECUTABLE, true];
      items.piperModel = [env.PIPER_MODEL_PATH!, false];
      items.piperConfig = [env.PIPER_CONFIG_PATH ?? env.PIPER_MODEL_PATH + '.json', false];
    }
    if (tts.includes('edge')) {
      items.ffmpeg = [env.FFMPEG_EXECUTABLE, true];
      items.edge = [env.EDGE_TTS_EXECUTABLE, true];
    }
  }
  const checks = await Promise.all(
    Object.entries(items).map(async ([name, [value, exe]]) => {
      const paths =
        exe && !value.includes('/')
          ? (process.env.PATH ?? '').split(delimiter).map((p) => join(p, value))
          : [value];
      for (const p of paths) {
        try {
          await access(p, exe ? constants.X_OK : constants.R_OK);
          if ((await stat(p)).isFile()) return [name, true] as const;
        } catch {
          /* try next path */
        }
      }
      return [name, false] as const;
    }),
  );
  return {
    ok: checks.every(([, ok]) => ok),
    detail:
      checks.map(([name, ok]) => name + ' ' + (ok ? 'available' : 'missing')).join(', ') ||
      'No external speech executables required',
  };
}

export async function voiceState(env: Env, db: mongo.Db) {
  const ownerId = env.TELEGRAM_OWNER_ID;
  const jobs = db.collection('voicejobs');
  const [pending, failed, input, output, pref, session] = await Promise.all([
    jobs.countDocuments({
      ownerId,
      state: { $nin: ['completed', 'failed', 'cancelled', 'delivery_unknown'] },
    }),
    jobs.countDocuments({ ownerId, state: { $in: ['failed', 'delivery_unknown'] } }),
    jobs.findOne(
      { ownerId, sttAt: { $exists: true } },
      { sort: { sttAt: -1 }, projection: { sttAt: 1 } },
    ),
    jobs.findOne(
      { ownerId, ttsAt: { $exists: true } },
      { sort: { ttsAt: -1 }, projection: { ttsAt: 1 } },
    ),
    db.collection('preferences').findOne({ ownerId }, { projection: { replyMode: 1 } }),
    db
      .collection('conversations')
      .findOne({ ownerId, channel: 'telegram', status: 'active' }, { projection: { _id: 1 } }),
  ]);
  const time = (v: unknown) => (v instanceof Date ? v.toISOString() : 'none');
  return [
    'Reasoning ' +
      (env.ASSISTANT_MODE==='dot'?'personal Dot':'explicit fallback '+env.LLM_PROVIDER) +
      ' | STT ' +
      (env.ENABLE_VOICE_INPUT ? env.STT_PROVIDER : 'disabled') +
      ' | TTS ' +
      (env.ENABLE_VOICE_REPLIES || env.ENABLE_VOICE_BRIEFINGS
        ? (env.TTS_PROVIDER ?? env.VOICE_PROVIDER)
        : 'disabled'),
    'Replies ' +
      (env.ENABLE_VOICE_REPLIES ? (pref?.replyMode ?? env.VOICE_REPLY_MODE) : 'text_only') +
      ' | Session ' +
      (session?._id ?? 'inactive'),
    'Voice queue: ' + pending + ' pending, ' + failed + ' failed or unconfirmed.',
    'Last transcription: ' + time(input?.sttAt) + ' | synthesis: ' + time(output?.ttsAt),
  ].join('\n');
}
export async function probeVoiceState(env: Env) {
  const connection = mongoose.createConnection(env.MONGODB_URI, {
    autoIndex: false,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 5000,
  });
  try {
    await connection.asPromise();
    return await voiceState(env, connection.db!);
  } finally {
    await connection.close();
  }
}
