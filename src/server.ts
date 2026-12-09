import { acquireConsumer, pollTelegram, telegramPollingApi } from './bot/polling.js';
import { createHash } from 'node:crypto';
import { startNotificationWorker } from './dot/notification-worker.js';
import { Notifications } from './dot/notifications.js';
import { InferencePool } from './voice/inference.js';
import { telegramVoice } from './voice/transport.js';
import 'dotenv/config';
import mongoose from 'mongoose';
import type { Update } from 'telegraf/types';
import { parseEnv } from './config/env.js';
import { connectDatabase, databaseReady } from './config/database.js';
import { createRedis, redisReady } from './config/redis.js';
import { createBot } from './bot/telegram.bot.js';
import { createApp } from './app.js';
import { logger } from './utils/logger.js';
import { errorInfo } from './utils/errors.js';
import { Preference } from './models/Preference.model.js';
import { Event } from './models/Event.model.js';
import { Briefing } from './models/Briefing.model.js';
import { Delivery } from './models/Delivery.model.js';
import { Integration } from './models/Integration.model.js';
import { EventRepository } from './events/event.repository.js';
import { seedMockEvents } from './events/mock.provider.js';
import { Conversation } from './models/Conversation.model.js';
import { StoredMessage } from './models/Message.model.js';
import { SessionService } from './conversation/session.service.js';
import { EventBridge, dotResponder } from './dot/bridge.js';
import { listenDotIngress, dotMcp } from './dot/mcp.js';
import { DotReceipt, DotSubscription } from './dot/models.js';
import { createProvider } from './ai/providers/provider.factory.js';
import { BriefingService } from './ai/briefing.service.js';
import { cleanup as cleanupVoiceFiles } from './voice/audio.js';
import { speechReadiness } from './voice/diagnostics.js';
import { normalizeSpeech } from './voice/normalize.js';
import { createSpeech } from './voice/speech.js';
import { VoiceConversation } from './voice/conversation.js';
import { DeliveryService, MongoDeliveryLedger } from './delivery/delivery.service.js';
import { TelegramDelivery } from './delivery/telegram.delivery.js';
import { MongoBriefingStore } from './scheduling/briefing.repository.js';
import { processBriefing } from './scheduling/briefing.worker.js';
import { createQueues, createWorkers, scheduleJobs } from './scheduling/queues.js';
import { WebhookReceipt } from './models/WebhookReceipt.model.js';
import { GitHubClient } from './integrations/github/github.client.js';
import { githubRouter } from './integrations/github/github.webhook.js';
import { GmailOAuth } from './integrations/gmail/gmail.oauth.js';
import { authorizedGmail } from './integrations/gmail/gmail.client.js';
import { monitorApplications } from './integrations/monitoring/monitoring.service.js';
import { syncSources } from './scheduling/sync.worker.js';
import { createToolRegistry } from './ai/tools/tool.registry.js';
import { ToolExecutor } from './ai/tools/tool.executor.js';
import { AssistantService } from './ai/assistant.service.js';
import { sourceStatuses } from './integrations/status.service.js';
import { describeBriefingSchedule } from './scheduling/schedule.service.js';
async function main() {
  const env = parseEnv(process.env);
  await connectDatabase(env.MONGODB_URI);
  await Promise.all([
    Preference.init(),
    Conversation.init(),
    StoredMessage.init(),
    Event.init(),
    Briefing.init(),
    Delivery.init(),
    Integration.init(),
    WebhookReceipt.init(),
  ]);
  const redis = createRedis(env.REDIS_URL);
  const workerRedis = createRedis(env.REDIS_URL, true);
  await Promise.all([redis.connect(), workerRedis.connect()]);
  const botIdentity = env.TELEGRAM_BOT_TOKEN.split(':', 1)[0]!;
  const lease = await acquireConsumer(
    redis,
    createHash('sha256').update(botIdentity).digest('hex'),
  );
  const cancelPolling = new AbortController();
  let stopOnLeaseLoss: () => void = () => process.exit(1);
  const heartbeat = setInterval(() => {
    void lease.renew().catch(() => {
      logger.error('Telegram consumer lease unavailable');
      stopOnLeaseLoss();
    });
  }, 10_000);
  const queues = createQueues(redis, env.QUEUE_PREFIX);
  const events = new EventRepository();
  const provider = env.ASSISTANT_MODE === 'explicit-fallback' ? createProvider(env) : undefined;
  const sessions = new SessionService(env, redis);
  if (env.ENABLE_MOCK_EVENTS) await seedMockEvents(events);
  const github = env.ENABLE_GITHUB
    ? new GitHubClient(env.GITHUB_TOKEN!, env.GITHUB_REPOSITORIES)
    : undefined;
  const oauth = env.ENABLE_GMAIL ? new GmailOAuth(env, redis) : undefined;
  const registry = createToolRegistry(env, {
    gmail: () => authorizedGmail(env),
    github,
    statuses: () => sourceStatuses(env),
  });
  let bridge: EventBridge | undefined;
  if (env.ENABLE_DOT_MCP) {
    await Promise.all([DotReceipt.init(), DotSubscription.init()]);
    bridge = new EventBridge(env, () =>
      bot.telegram.sendMessage(
        env.TELEGRAM_OWNER_ID,
        'CallBot received the approved Dot bridge test.',
      ),
    );
  }
  const assistant = provider
    ? new AssistantService(
        provider,
        env,
        new ToolExecutor(registry, env.TELEGRAM_OWNER_ID),
        sessions,
      )
    : dotResponder(env, sessions, bridge);
  const pool = new InferencePool(env.VOICE_WORKER_CONCURRENCY);
  const speech = createSpeech(env, pool);
  let voice: VoiceConversation | undefined;
  const bot: ReturnType<typeof createBot> = createBot(env, {
    dotBrief: !provider
      ? (actor, id) =>
          assistant.respond(
            'Please prepare my briefing using your authorized connections.',
            actor,
            String(id),
          )
      : undefined,
    turn:
      env.ENABLE_VOICE_INPUT || env.ENABLE_VOICE_REPLIES
        ? (actor, input) => voice!.accept(actor, input)
        : undefined,
    cancel: async (id) => {
      await voice?.cancel(id);
    },
    status: async () => {
      const sources = (await sourceStatuses(env))
        .map(
          (s) => `${s.source}: ${s.status}\n${s.detail}\nLast sync: ${s.lastSyncedAt ?? 'never'}`,
        )
        .join('\n\n');
      return [
        sources,
        provider
          ? await describeBriefingSchedule(queues.briefing, env.USER_TIMEZONE)
          : 'Briefings are prepared by your Dot. The standalone briefing schedule is inactive.',
        voice
          ? await voice.status()
          : 'Reasoning ' +
            (env.ASSISTANT_MODE === 'dot'
              ? 'personal Dot'
              : 'explicit fallback ' + env.LLM_PROVIDER) +
            ' | conversation speech disabled; briefing TTS ' +
            (env.ENABLE_VOICE_BRIEFINGS ? (env.TTS_PROVIDER ?? env.VOICE_PROVIDER) : 'disabled'),
        (await speechReadiness(env)).detail,
      ].join('\n\n');
    },
    brief: async (updateId) => {
      await queues.briefing.add('manual-briefing', {}, { jobId: `telegram-${updateId}` });
    },
    chat: (text, actor, id, replyTo) =>
      assistant.respond(text, actor, String(id), undefined, false, replyTo),
    session: (cmd, actor, id) => sessions.command(cmd, actor, id),
    gmailLink: oauth ? () => oauth.authorizationLink() : undefined,
  });
  if (env.ENABLE_VOICE_INPUT || env.ENABLE_VOICE_REPLIES) {
    voice = new VoiceConversation(
      env,
      speech,
      assistant,
      sessions,
      telegramVoice(env, bot.telegram),
      redis,
    );
    await voice.start(workerRedis);
  }
  const sweepBriefingFiles =
    !voice &&
    env.ENABLE_VOICE_BRIEFINGS &&
    [env.TTS_PROVIDER ?? env.VOICE_PROVIDER, env.TTS_FALLBACK_PROVIDER].some(
      (id) => id === 'edge' || id === 'piper' || id === 'kokoro',
    );
  if (sweepBriefingFiles)
    await cleanupVoiceFiles(env).catch(() => logger.warn('Voice workspace cleanup deferred'));
  const delivery = new DeliveryService(
    new TelegramDelivery(bot.telegram),
    new MongoDeliveryLedger(),
  );
  await scheduleJobs(queues, env);
  const workers = createWorkers(
    workerRedis,
    {
      telegram: async (update) => {
        await bot.handleUpdate(update);
      },
      briefing: async (jobKey) => {
        if (!provider) return;
        if (sweepBriefingFiles)
          await cleanupVoiceFiles(env).catch(() => logger.warn('Voice workspace cleanup deferred'));
        const pref = await Preference.findOne({ ownerId: env.TELEGRAM_OWNER_ID }).lean();
        if (!pref) {
          logger.info({ jobId: jobKey }, 'Briefing skipped; owner must send /start');
          return;
        }
        await processBriefing(jobKey, {
          store: new MongoBriefingStore(env.BRIEFING_INTERVAL_HOURS),
          events,
          generator: new BriefingService(provider, env.LLM_BRIEFING_OUTPUT_TOKENS),
          delivery,
          voice: env.ENABLE_VOICE_BRIEFINGS
            ? {
                generate: async (text: string) =>
                  (
                    await speech.synthesize(
                      normalizeSpeech(text),
                      AbortSignal.timeout(env.VOICE_JOB_TIMEOUT_MS),
                    )
                  ).audio,
              }
            : undefined,
          sources: () => sourceStatuses(env),
          chatId: env.TELEGRAM_OWNER_ID,
          timezone: env.USER_TIMEZONE,
          retentionDays: env.EVENT_RETENTION_DAYS,
        });
      },
      sync: () => syncSources(env, events, github),
      monitoring: () => monitorApplications(env.MONITORED_APPLICATIONS, events),
    },
    env.QUEUE_PREFIX,
  );
  let notices: Notifications | undefined;
  let closeNotices: (() => Promise<void>) | undefined;
  if (bridge) {
    const local = createSpeech(
      {
        ...env,
        TTS_PROVIDER: 'kokoro',
        TTS_FALLBACK_PROVIDER: undefined,
        KOKORO_VOICE: 'bm_george',
        KOKORO_SPEED: 0.85,
      },
      pool,
    );
    const owner = env.TELEGRAM_OWNER_ID;
    const transport = telegramVoice(env, bot.telegram);
    const service = new Notifications(env, {
      synthesize: async (text, stage) =>
        (await local.synthesize(text, AbortSignal.timeout(env.TTS_TIMEOUT_MS), stage)).audio,
      text: async (text, requestReply) =>
        (
          await bot.telegram.sendMessage(owner, text, {
            link_preview_options: { is_disabled: true },
            ...(requestReply ? { reply_markup: { force_reply: true as const } } : {}),
          })
        ).message_id,
      voice: async (audio, requestReply) =>
        (await transport.audio(owner, audio, requestReply)).message_id,
    });
    notices = service;
    closeNotices = await startNotificationWorker(
      env.QUEUE_PREFIX,
      redis,
      workerRedis,
      service,
      bridge,
    );
  }
  let stopping = false;
  let telegramReady = false;
  let polling: Promise<void> | undefined;
  async function admitUpdate(update: Update) {
    await queues.telegram.add('update', update, { jobId: `update-${update.update_id}` });
  }
  const router = bridge ? dotMcp(env, bridge, undefined, notices) : undefined;
  const app = createApp({
    dotRouter: env.DOT_MCP_LOCAL_PORT ? undefined : router,
    githubRouter:
      github && env.GITHUB_WEBHOOK_SECRET
        ? githubRouter(env.GITHUB_WEBHOOK_SECRET, env.GITHUB_REPOSITORIES, events)
        : undefined,
    oauthRouter: oauth?.router(),
    ready: async () =>
      !stopping &&
      telegramReady &&
      (await databaseReady()) &&
      (await redisReady(redis)) &&
      (await redisReady(workerRedis)),
    telegram:
      env.TELEGRAM_MODE === 'webhook'
        ? {
            secret: env.TELEGRAM_WEBHOOK_SECRET!,
            handle: async (update) => {
              await admitUpdate(update as Update);
            },
          }
        : undefined,
  });
  // A local tunnel profile gets a dedicated MCP listener with no operational routes.
  const mcpServer = router && env.DOT_MCP_LOCAL_PORT ? listenDotIngress(router, env) : undefined;
  const server = app.listen(
    {
      port: env.PORT,
      host:
        env.DOT_MCP_LOCAL_PORT || (env.NODE_ENV === 'production' && env.TELEGRAM_MODE === 'polling')
          ? '127.0.0.1'
          : undefined,
    },
    () => logger.info({ port: env.PORT }, 'CallBot listening'),
  );
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(process.exitCode || 1), 25_000).unref();
    const closed = Promise.all(
      [server, ...(mcpServer ? [mcpServer] : [])].map(
        (listener) => new Promise<void>((resolve) => listener.close(() => resolve())),
      ),
    );
    cancelPolling.abort();
    await polling;
    await Promise.all(workers.map((w) => w.close()));
    await closeNotices?.();
    await voice?.close();
    await Promise.all(Object.values(queues).map((q) => q.close()));
    clearInterval(heartbeat);
    await lease.release().catch(() => logger.warn('Telegram consumer lease will expire'));
    await Promise.all([redis.quit(), workerRedis.quit(), mongoose.disconnect(), closed]);
    clearTimeout(deadline);
  };
  stopOnLeaseLoss = () => {
    process.exitCode = 1;
    void shutdown();
  };
  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
  if (env.TELEGRAM_MODE === 'webhook') {
    bot.botInfo = await bot.telegram.getMe();
    await bot.telegram.setWebhook(env.TELEGRAM_WEBHOOK_URL!, {
      secret_token: env.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ['message'],
    });
    telegramReady = true;
  } else {
    polling = pollTelegram(
      {
        ...telegramPollingApi(bot),
        admit: async (update) => {
          const msg = 'message' in update ? update.message : undefined;
          if (
            msg?.from?.id === env.TELEGRAM_OWNER_ID &&
            msg.chat.type === 'private' &&
            msg.chat.id === env.TELEGRAM_OWNER_ID
          )
            await admitUpdate(update);
        },
        renew: lease.renew,
        ready: (value) => {
          telegramReady = value;
        },
      },
      cancelPolling.signal,
    ).catch((error: unknown) => {
      if (cancelPolling.signal.aborted) return;
      const info = errorInfo(error);
      process.exitCode = info.status === 409 ? 78 : 1;
      telegramReady = false;
      logger.error({ error: info }, 'Polling stopped');
      void shutdown();
    });
  }
}
void main().catch((error: unknown) => {
  logger.fatal(
    { error: errorInfo(error) },
    'Startup failed; check configuration and mandatory dependencies',
  );
  process.exit(1);
});
