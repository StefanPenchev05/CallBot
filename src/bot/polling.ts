import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from 'ioredis';
import type { Telegraf } from 'telegraf';
import type { Update } from 'telegraf/types';
import { AppError, errorInfo } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

// Independent of QUEUE_PREFIX so two releases using the same bot share a fence.
export async function acquireConsumer(redis: Redis, botId: string) {
  const key = 'callbot:telegram-consumer:' + botId;
  const token = randomUUID();
  const ttl = 60_000;
  if (!(await redis.set(key, token, 'PX', ttl, 'NX'))) throw new AppError('TELEGRAM_CONSUMER_BUSY');
  return {
    async renew() {
      const owned = await redis.eval(
        "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('pexpire',KEYS[1],ARGV[2]) end return 0",
        1,
        key,
        token,
        ttl,
      );
      if (!owned) throw new AppError('TELEGRAM_CONSUMER_LOST');
    },
    async release() {
      await redis.eval(
        "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) end",
        1,
        key,
        token,
      );
    },
  };
}

export function telegramPollingApi(bot: Telegraf) {
  // The SDK declares the older abort-controller shim. Its node-fetch transport
  // accepts native WHATWG signals for cancellation and request deadlines.
  const options = (signal: AbortSignal) =>
    ({ signal }) as unknown as NonNullable<Parameters<typeof bot.telegram.callApi>[2]>;
  return {
    async initialize(signal: AbortSignal) {
      bot.botInfo = await bot.telegram.callApi('getMe', {}, options(signal));
      const info = await bot.telegram.callApi('getWebhookInfo', {}, options(signal));
      if (info.url) throw new AppError('TELEGRAM_WEBHOOK_ACTIVE', 409);
    },
    read: (offset: number, signal: AbortSignal) =>
      bot.telegram.callApi(
        'getUpdates',
        {
          offset,
          limit: 50,
          timeout: 20,
          allowed_updates: ['message'],
        },
        options(signal),
      ),
  };
}

interface Polling {
  initialize(signal: AbortSignal): Promise<void>;
  read(offset: number, signal: AbortSignal): Promise<Update[]>;
  admit(update: Update): Promise<void>;
  renew(): Promise<void>;
  ready(value: boolean): void;
}

// Starting at zero asks for the earliest unconfirmed update. On replay, the
// queue's stable job ID covers the gap between admission and the next request.
export async function pollTelegram(io: Polling, signal: AbortSignal) {
  let offset = 0;
  let initialized = false;
  let delay = 500;
  while (!signal.aborted) {
    await io.renew();
    let updates: Update[];
    try {
      const request = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      if (!initialized) {
        await io.initialize(request);
        initialized = true;
      }
      updates = await io.read(offset, request);
    } catch (error) {
      if (signal.aborted) return;
      io.ready(false);
      offset = 0; // A lost response may have already confirmed the previous batch.
      const { status } = errorInfo(error);
      if (error instanceof AppError || (status && status < 500 && status !== 429)) {
        if (status === 409 && !(error instanceof AppError))
          throw new AppError('TELEGRAM_CONSUMER_CONFLICT', 409);
        throw error;
      }
      const retryAfter = (error as { response?: { parameters?: { retry_after?: number } } })
        ?.response?.parameters?.retry_after;
      const wait = Math.max(delay, Number.isFinite(retryAfter) ? retryAfter! * 1000 : 0);
      logger.warn({ status, retryMs: wait }, 'Telegram polling will retry');
      // Observe provider flood-control intervals while keeping shutdown cancellable.
      for (let remaining = wait; remaining > 0 && !signal.aborted; remaining -= 30_000)
        await sleep(Math.min(remaining, 30_000), undefined, { signal }).catch(() => {});
      delay = Math.min(delay * 2, 30_000);
      continue;
    }
    if (signal.aborted) return;
    await io.renew();
    for (const update of updates) {
      if (signal.aborted) return;
      await io.admit(update);
    }
    // An empty response already confirmed the previous batch. Forget the offset
    // because Telegram can randomize the next ID after a week without updates.
    offset = updates.length ? updates[updates.length - 1]!.update_id + 1 : 0;
    io.ready(true);
    delay = 500;
  }
}
