import { randomUUID } from 'node:crypto';
import { speechReadiness, probeVoiceState } from '../voice/diagnostics.js';
import mongoose from 'mongoose';
import { Redis } from 'ioredis';
import { Telegram } from 'telegraf';
import { z } from 'zod';
import { parseEnv, type Env } from '../config/env.js';
import { createProvider } from '../ai/providers/provider.factory.js';
import { BriefingService } from '../ai/briefing.service.js';
import { AppError } from '../utils/errors.js';

export interface SmokeResult {
  check: 'configuration' | 'mongodb' | 'redis' | 'telegram' | 'reasoning' | 'voice';
  status: 'PASS' | 'FAIL' | 'SKIP';
  detail: string;
}
export interface SmokeProbes {
  mongodb(env: Env): Promise<void>;
  redis(env: Env): Promise<void>;
  telegram(env: Env): Promise<void>;
  reasoning(env: Env): Promise<void>;
}

export async function probeMongoDB(env: Pick<Env, 'MONGODB_URI'>) {
  const connection = mongoose.createConnection(env.MONGODB_URI, {
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000,
    socketTimeoutMS: 10_000,
    autoIndex: false,
  });
  const name = `__callbot_smoke_${randomUUID().replaceAll('-', '')}`;
  let created = false;
  try {
    await connection.asPromise();
    const db = connection.db!;
    await db.command({ ping: 1 });
    // A successful ping does not prove that MongoDB can create the required indexes.
    const collection = await db.createCollection(name);
    created = true;
    await collection.createIndex({ nonce: 1 }, { unique: true, maxTimeMS: 10_000 });
    await collection.insertOne({ nonce: 'callbot-connectivity-check' });
    if (!(await collection.findOne({ nonce: 'callbot-connectivity-check' })))
      throw new AppError('SMOKE_DB_READ_FAILED');
  } finally {
    try {
      // Only this run's newly created collection can be removed; never existing application data.
      if (created) await connection.db!.collection(name).drop();
    } finally {
      await connection.close();
    }
  }
}

export async function probeRedis(env: Pick<Env, 'REDIS_URL'>) {
  const redis = new Redis(env.REDIS_URL, {
    lazyConnect: true,
    connectTimeout: 5000,
    commandTimeout: 5000,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
    enableOfflineQueue: false,
  });
  redis.on('error', () => {
    /* Report a sanitized failure through the runner. */
  });
  const key = `callbot:smoke:${randomUUID()}`;
  let created = false;
  try {
    await redis.connect();
    if ((await redis.ping()) !== 'PONG') throw new AppError('SMOKE_REDIS_PING_FAILED');
    created = (await redis.set(key, 'ok', 'EX', 30, 'NX')) === 'OK';
    if (!created || (await redis.get(key)) !== 'ok') throw new AppError('SMOKE_REDIS_WRITE_FAILED');
    // BullMQ uses Lua; checking SET alone misses an important ACL restriction.
    if ((await redis.eval("return redis.call('get', KEYS[1])", 1, key)) !== 'ok')
      throw new AppError('SMOKE_REDIS_LUA_FAILED');
  } finally {
    try {
      if (created && redis.status === 'ready') await redis.del(key);
    } finally {
      redis.disconnect();
    }
  }
}

export async function probeTelegram(env: Env) {
  const telegram = new Telegram(env.TELEGRAM_BOT_TOKEN);
  // Telegraf types reference its legacy AbortSignal; node-fetch also accepts Node's standard signal.
  const options = { signal: AbortSignal.timeout(10_000) } as unknown as NonNullable<
    Parameters<Telegram['callApi']>[2]
  >;
  const bot = await telegram.callApi('getMe', {}, options);
  if (!bot.is_bot || bot.id === env.TELEGRAM_OWNER_ID) throw new AppError('SMOKE_OWNER_IS_BOT');
  const webhook = await telegram.callApi('getWebhookInfo', {}, options);
  if (env.TELEGRAM_MODE === 'polling' && webhook.url) throw new AppError('SMOKE_EXISTING_WEBHOOK');
  if (env.TELEGRAM_MODE === 'webhook' && webhook.url !== env.TELEGRAM_WEBHOOK_URL)
    throw new AppError('SMOKE_WEBHOOK_NOT_REGISTERED');
  // No getUpdates, sendMessage, or webhook mutation: this probe cannot consume owner commands.
}

export async function probeReasoning(env: Env) {
  const now = new Date();
  await new BriefingService(createProvider(env), env.LLM_BRIEFING_OUTPUT_TOKENS).generate(
    [
      {
        id: 'smoke-event',
        source: 'monitoring',
        sourceEventId: 'smoke-event',
        type: 'smoke.synthetic',
        title: '[SYNTHETIC] Connectivity test',
        description:
          'Synthetic test data only. No application health was checked. Write a very brief report.',
        occurredAt: now,
        detectedAt: now,
        priority: 'low',
        metadata: {},
      },
    ],
    [
      {
        source: 'monitoring',
        status: 'unknown',
        lastSyncedAt: null,
        detail: 'Synthetic smoke test; real application health is unknown.',
      },
    ],
  );
}

const liveProbes: SmokeProbes = {
  mongodb: probeMongoDB,
  redis: probeRedis,
  telegram: probeTelegram,
  reasoning: probeReasoning,
};
const success = {
  mongodb:
    'Connected; temporary write, read and unique-index creation succeeded; probe collection removed.',
  redis: 'Connected; temporary write/read and BullMQ Lua capability succeeded; probe key removed.',
  telegram:
    'Real Telegram getMe and delivery-mode checks passed. Owner identity and message delivery still require the manual /start → /brief check.',
  reasoning:
    'Configured reasoning provider returned a valid structured briefing for synthetic data. Voice and conversational tools were not tested.',
};
export function smokeFailure(check: SmokeResult['check'], error: unknown) {
  const status =
    error && typeof error === 'object'
      ? ((error as { status?: unknown; response?: { error_code?: unknown } }).status ??
        (error as { response?: { error_code?: unknown } }).response?.error_code)
      : undefined;
  if (error instanceof AppError) {
    if (error.code === 'SMOKE_OWNER_IS_BOT')
      return 'TELEGRAM_OWNER_ID must be your personal user ID, not the bot ID.';
    if (error.code === 'SMOKE_EXISTING_WEBHOOK')
      return 'A webhook is registered. Stop the other deployment or intentionally switch delivery mode before polling. Nothing was changed.';
    if (error.code === 'SMOKE_WEBHOOK_NOT_REGISTERED')
      return 'Expected production webhook is not registered. Start the configured application, then rerun this check.';
  }
  if (check === 'mongodb')
    return 'MongoDB connection/write/index probe failed. Check the URI, database permissions, and free disk space (MongoDB 8 defaults to 500 MiB minimum for index builds).';
  if (check === 'redis')
    return 'Redis connection/write/Lua probe failed. Check the URL, service availability, ACLs and disk space.';
  if (status === 401)
    return 'Provider rejected authentication (HTTP 401). Check the credential locally; do not paste it into logs or chat.';
  if (status === 403)
    return 'Provider denied access (HTTP 403). Check account and project permissions.';
  if (status === 429) return 'Provider returned HTTP 429. Check quota, billing and rate limits.';
  if (check === 'reasoning')
    return 'Responses generation or structured-output validation failed. Check the configured reasoning model access/compatibility, billing and network connectivity.';
  return 'Telegram connectivity failed. Check the bot token and network connectivity.';
}

export async function runSmokeChecks(
  input: NodeJS.ProcessEnv,
  localOnly = false,
  probes: SmokeProbes = liveProbes,
): Promise<SmokeResult[]> {
  let env: Env;
  try {
    env = parseEnv(input);
  } catch (error) {
    const fields =
      error instanceof z.ZodError
        ? [...new Set(error.issues.map((issue) => String(issue.path[0])))].sort().join(', ')
        : 'configuration';
    return [
      {
        check: 'configuration',
        status: 'FAIL',
        detail: `Missing or invalid settings: ${fields}. Values are intentionally not printed.`,
      },
      ...(['mongodb', 'redis', 'telegram', 'reasoning'] as const).map((check) => ({
        check,
        status: 'SKIP' as const,
        detail: 'Configuration must pass first; connectivity was not verified.',
      })),
    ];
  }
  const speech = await speechReadiness(env);
  const results: SmokeResult[] = [
    {
      check: 'configuration',
      status: speech.ok ? 'PASS' : 'FAIL',
      detail: `Reasoning ${env.ASSISTANT_MODE==='dot'?'personal Dot':'explicit fallback '+env.LLM_PROVIDER}; STT ${env.ENABLE_VOICE_INPUT ? env.STT_PROVIDER : 'disabled'}; TTS ${env.TTS_PROVIDER ?? env.VOICE_PROVIDER}. ${speech.detail}. Configuration valid. Gmail ${env.ENABLE_GMAIL ? 'enabled' : 'disabled'}; GitHub ${env.ENABLE_GITHUB ? 'enabled' : 'disabled'}; neither connector is contacted by this smoke test.`,
    },
  ];
  for (const check of ['mongodb', 'redis', 'telegram', 'reasoning'] as const) {
    if(check==='reasoning' && env.ASSISTANT_MODE==='dot'){results.push({check,status:'SKIP', detail:'Dot mode. Verify the owner-installed MCP plugin and event subscription in Chief.'});continue;}
    if (localOnly && (check === 'telegram' || check === 'reasoning')) {
      results.push({
        check,
        status: 'SKIP',
        detail: '--local-only: real provider connectivity was not verified.',
      });
      continue;
    }
    try {
      await probes[check](env);
      results.push({ check, status: 'PASS', detail: success[check] });
    } catch (error) {
      results.push({ check, status: 'FAIL', detail: smokeFailure(check, error) });
    }
  }
  if (env.ENABLE_VOICE_INPUT || env.ENABLE_VOICE_REPLIES) {
    try {
      results.push({ check: 'voice', status: 'PASS', detail: await probeVoiceState(env) });
    } catch {
      results.push({
        check: 'voice',
        status: 'FAIL',
        detail: 'Voice state unavailable in MongoDB.',
      });
    }
  }
  return results;
}
