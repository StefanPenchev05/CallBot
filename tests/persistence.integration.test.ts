import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { Redis } from 'ioredis';
import { Queue, Worker, QueueEvents } from 'bullmq';
import request from 'supertest';
import { createHmac, randomUUID } from 'node:crypto';
import { Event } from '../src/models/Event.model.js';
import { Briefing } from '../src/models/Briefing.model.js';
import { Delivery } from '../src/models/Delivery.model.js';
import { Integration } from '../src/models/Integration.model.js';
import { Preference } from '../src/models/Preference.model.js';
import { WebhookReceipt } from '../src/models/WebhookReceipt.model.js';
import { EventRepository } from '../src/events/event.repository.js';
import { MongoBriefingStore } from '../src/scheduling/briefing.repository.js';
import { processBriefing } from '../src/scheduling/briefing.worker.js';
import { DeliveryService, MongoDeliveryLedger } from '../src/delivery/delivery.service.js';
import { githubRouter } from '../src/integrations/github/github.webhook.js';
import { createApp } from '../src/app.js';
import { monitorApplications } from '../src/integrations/monitoring/monitoring.service.js';
import { applicationSchema, parseEnv } from '../src/config/env.js';
import { sourceStatuses } from '../src/integrations/status.service.js';
import { GmailOAuth } from '../src/integrations/gmail/gmail.oauth.js';
import { AssistantService } from '../src/ai/assistant.service.js';
import { ToolExecutor } from '../src/ai/tools/tool.executor.js';
import { createToolRegistry } from '../src/ai/tools/tool.registry.js';
import type OpenAI from 'openai';
import { Telegram } from 'telegraf';
import type { Update } from 'telegraf/types';
import { createBot } from '../src/bot/telegram.bot.js';
const enabled = process.env.RUN_INTEGRATION_TESTS === 'true';
const models = [Event, Briefing, Delivery, Integration, Preference, WebhookReceipt];
const mongoUri = process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27018/callbot_test';
const redisUrl = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6380';
const env = parseEnv({
  MONGODB_URI: mongoUri,
  REDIS_URL: redisUrl,
  TELEGRAM_BOT_TOKEN: 'fake',
  TELEGRAM_OWNER_ID: '123',
  OPENAI_API_KEY: 'fake',
  OPENAI_MODEL: 'configured-model',
});
describe.skipIf(!enabled)('real MongoDB and Redis integration', () => {
  let redis: Redis;
  const events = new EventRepository();
  beforeAll(async () => {
    if (!new URL(mongoUri.replace('mongodb:', 'http:')).pathname.endsWith('_test'))
      throw new Error('TEST_MONGODB_URI database name must end in _test');
    await mongoose.connect(mongoUri);
    await Promise.all(models.map((m) => m.init()));
    redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
    await redis.ping();
  }, 20_000);
  beforeEach(async () => {
    await Promise.all(models.map((m) => m.collection.deleteMany({})));
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await redis?.quit();
  });
  const ingest = () =>
    events.ingest({
      source: 'github',
      sourceEventId: 'issue-1',
      type: 'github.issue',
      title: 'New issue',
      description: 'Needs attention',
      occurredAt: new Date(),
      priority: 'high',
      metadata: {},
    });
  it('initializes the authorized Telegram owner and routes commands and follow-up text', async () => {
    const api = vi
      .spyOn(Telegram.prototype, 'callApi')
      .mockResolvedValue({ message_id: 1 } as never);
    const services = {
      status: vi.fn(async () => 'Sources unknown'),
      brief: vi.fn(async () => {}),
      chat: vi.fn(async () => 'Answer'),
    };
    const bot = createBot(env, services);
    bot.botInfo = {
      id: 999,
      is_bot: true,
      first_name: 'CallBot',
      username: 'callbot_test',
      can_join_groups: false,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
    };
    const update = (text: string, owner = 123, id = 1): Update => ({
      update_id: id,
      message: {
        message_id: id,
        date: 1,
        from: { id: owner, is_bot: false, first_name: 'Owner' },
        chat: { id: owner, type: 'private', first_name: 'Owner' },
        text,
        ...(text.startsWith('/')
          ? { entities: [{ type: 'bot_command', offset: 0, length: text.length }] }
          : {}),
      },
    });
    try {
      await bot.handleUpdate(update('/start', 456));
      expect(api).not.toHaveBeenCalled();
      expect(await Preference.countDocuments()).toBe(0);
      await bot.handleUpdate(update('/start'));
      expect(await Preference.findOne().lean()).toMatchObject({ ownerId: 123, chatId: 123 });
      await bot.handleUpdate(update('/brief', 123, 2));
      expect(services.brief).toHaveBeenCalledExactlyOnceWith(2);
      await bot.handleUpdate(update('/status', 123, 3));
      expect(services.status).toHaveBeenCalledOnce();
      await bot.handleUpdate(update('Explain the issue', 123, 4));
      expect(services.chat).toHaveBeenCalledWith('Explain the issue', {
        userId: 123,
        chatId: 123,
        chatType: 'private',
      });
    } finally {
      api.mockRestore();
    }
  });
  it('deduplicates concurrent event ingestion using the real unique index', async () => {
    await Promise.all(Array.from({ length: 12 }, ingest));
    expect(await Event.countDocuments()).toBe(1);
    expect(await events.unreported(new Date())).toHaveLength(1);
  });
  it('retains failed briefing events, resumes persisted output, then acknowledges after text delivery', async () => {
    await ingest();
    const provider = {
      sendText: vi
        .fn()
        .mockRejectedValueOnce(new Error('network unavailable'))
        .mockResolvedValue('message-id'),
      sendVoice: vi.fn(),
    };
    const generator = {
      generate: vi.fn(async (items) => ({
        headline: 'One issue',
        summary: 'Review issue',
        priority: 'high' as const,
        sections: [
          {
            source: 'github' as const,
            title: 'Issue',
            content: 'Needs attention',
            eventIds: items.map((i: { id: string }) => i.id),
          },
        ],
        actionItems: [],
        spokenBriefing: 'One issue.',
      })),
    };
    const dependencies = () => ({
      store: new MongoBriefingStore(),
      events: new EventRepository(),
      generator,
      delivery: new DeliveryService(provider, new MongoDeliveryLedger()),
      sources: async () => [
        {
          source: 'gmail',
          status: 'unknown' as const,
          detail: 'not connected',
          lastSyncedAt: null,
        },
      ],
      chatId: 123,
      timezone: 'Europe/Luxembourg',
      retentionDays: 90,
    });
    await expect(processBriefing('job-1', dependencies())).rejects.toThrow();
    expect(await events.unreported(new Date())).toHaveLength(1);
    expect(await Briefing.findOne().lean()).toMatchObject({
      deliveryStatus: 'failed',
      generationStatus: 'generated',
    });
    // Fresh service instances simulate restart: all continuity comes from MongoDB.
    await processBriefing('job-1', dependencies());
    expect(await events.unreported(new Date())).toHaveLength(0);
    expect(generator.generate).toHaveBeenCalledOnce();
    expect(await Delivery.findOne().lean()).toMatchObject({ status: 'delivered', attempts: 2 });
    await processBriefing('job-1', dependencies());
    expect(provider.sendText).toHaveBeenCalledTimes(2);
    expect((await Event.findOne().lean())?.expireAt).toBeInstanceOf(Date);
  });
  it('recovers the event acknowledgement crash gap without sending text again', async () => {
    await ingest();
    const provider = { sendText: vi.fn(async () => '1'), sendVoice: vi.fn() };
    const realAck = events.acknowledge.bind(events);
    const ack = vi
      .spyOn(events, 'acknowledge')
      .mockRejectedValueOnce(new Error('db outage'))
      .mockImplementation(realAck);
    const deps = {
      store: new MongoBriefingStore(),
      events,
      generator: {
        generate: async () => ({
          headline: 'Update',
          summary: '',
          priority: 'low' as const,
          sections: [],
          actionItems: [],
          spokenBriefing: 'Update',
        }),
      },
      delivery: new DeliveryService(provider, new MongoDeliveryLedger()),
      sources: async () => [],
      chatId: 123,
      timezone: 'Europe/Luxembourg',
      retentionDays: 90,
    };
    await expect(processBriefing('ack-gap', deps)).rejects.toThrow();
    await processBriefing('ack-gap', deps);
    expect(provider.sendText).toHaveBeenCalledOnce();
    expect(await events.unreported(new Date())).toHaveLength(0);
    ack.mockRestore();
  });
  it('deduplicates signed GitHub deliveries and does not ingest unsigned payloads', async () => {
    const app = createApp({
      ready: async () => true,
      githubRouter: githubRouter('secret', ['owner/repo'], events),
    });
    const body = JSON.stringify({
      repository: { full_name: 'owner/repo' },
      issue: {
        id: 1,
        number: 1,
        title: 'Issue',
        body: 'hello',
        state: 'open',
        created_at: '2026-11-01T12:00:00Z',
        updated_at: '2026-11-01T12:00:00Z',
      },
    });
    const signature = 'sha256=' + createHmac('sha256', 'secret').update(body).digest('hex');
    await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .send(body)
      .expect(401);
    const send = () =>
      request(app)
        .post('/webhooks/github')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'issues')
        .set('X-GitHub-Delivery', 'delivery-1')
        .set('X-Hub-Signature-256', signature)
        .send(body);
    await send().expect(202);
    await send().expect(200);
    expect(await Event.countDocuments()).toBe(1);
    expect(await WebhookReceipt.countDocuments()).toBe(1);
  });
  it('persists a monitoring outbox before publishing a transition and drains it after failure', async () => {
    const apps = [
      applicationSchema.parse({ id: 'test', name: 'Test', url: 'https://example.com' }),
    ];
    const failing = { ingest: vi.fn().mockRejectedValue(new Error('write failed')) };
    await expect(
      monitorApplications(apps, failing, async () => ({ ok: false, latencyMs: 2 })),
    ).rejects.toThrow();
    expect((await Integration.findOne().lean())?.state.pendingEvent).toBeDefined();
    await monitorApplications(apps, events, async () => ({ ok: false, latencyMs: 2 }));
    expect(await Event.countDocuments()).toBe(1);
    expect((await Integration.findOne().lean())?.state.pendingEvent).toBeUndefined();
  });
  it('reports disabled, failed, never-checked and stale sources as unknown health', async () => {
    const apps = [
      applicationSchema.parse({ id: 'test', name: 'Test', url: 'https://example.com' }),
    ];
    await Integration.create({
      key: 'monitoring:test',
      source: 'monitoring',
      status: 'connected',
      lastAttemptAt: new Date(0),
      state: { health: 'healthy' },
    });
    const statuses = await sourceStatuses({ ...env, MONITORED_APPLICATIONS: apps });
    expect(statuses.find((s) => s.source === 'gmail')?.status).toBe('disabled');
    expect(statuses.find((s) => s.source === 'monitoring:test')).toMatchObject({
      status: 'unknown',
      detail: expect.stringContaining('health unknown'),
    });
  });
  it('creates single-use OAuth state and read-only authorization links', async () => {
    const oauth = new GmailOAuth(
      {
        ...env,
        ENABLE_GMAIL: true,
        GOOGLE_CLIENT_ID: 'client',
        GOOGLE_CLIENT_SECRET: 'secret',
        GOOGLE_REDIRECT_URI: 'http://localhost:3000/oauth/google/callback',
      },
      redis,
    );
    const url = new URL(await oauth.authorizationLink());
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.readonly');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const app = createApp({ ready: async () => true, oauthRouter: oauth.router() });
    await request(app)
      .get('/oauth/google/callback')
      .query({ state: 'a'.repeat(43), code: 'fake' })
      .expect(400);
    expect(await Integration.countDocuments()).toBe(0);
  });
  it('runs the Responses function-call loop with the last delivered briefing and bounded history', async () => {
    await Briefing.create({
      jobKey: 'previous',
      windowStart: new Date(),
      windowEnd: new Date(),
      deliveryStatus: 'delivered',
      generatedText: 'Prior issue: owner/repo #42 needs review.',
    });
    await Preference.create({
      ownerId: 123,
      chatId: 123,
      timezone: 'Europe/Luxembourg',
      history: Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user',
        content: 'old',
      })),
    });
    const registry = createToolRegistry(env, {
      gmail: vi.fn(),
      statuses: async () => [
        { source: 'monitoring', status: 'disabled', detail: 'health unknown', lastSyncedAt: null },
      ],
    });
    const create = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'completed',
        output: [
          {
            type: 'function_call',
            name: 'get_application_status',
            arguments: '{"applicationId":null}',
            call_id: 'call-1',
          },
        ],
      })
      .mockResolvedValueOnce({
        status: 'completed',
        output: [],
        output_text: 'No monitoring is configured; health is unknown.',
      });
    const assistant = new AssistantService(
      { responses: { create } } as unknown as OpenAI,
      'model',
      123,
      new ToolExecutor(registry, 123),
      redis,
      [],
      [],
    );
    expect(
      await assistant.respond('How are my apps?', {
        userId: 123,
        chatId: 123,
        chatType: 'private',
      }),
    ).toContain('unknown');
    expect(create).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(create.mock.calls[0]?.[0].input)).toContain('owner/repo #42');
    expect(JSON.stringify(create.mock.calls[1]?.[0].input)).toContain('function_call_output');
    expect((await Preference.findOne().lean())?.history).toHaveLength(12);
  });
  it('upserts schedulers idempotently and serializes jobs across two workers', async () => {
    const name = `callbot-test-${randomUUID()}`;
    const queue = new Queue(name, { connection: redis });
    const queueEvents = new QueueEvents(name, { connection: redis });
    let running = 0;
    let maxRunning = 0;
    const process = async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 30));
      running--;
    };
    const workers = [
      new Worker(name, process, { connection: redis }),
      new Worker(name, process, { connection: redis }),
    ];
    try {
      await queue.setGlobalConcurrency(1);
      await queue.upsertJobScheduler('stable', { every: 28_800_000 });
      await queue.upsertJobScheduler('stable', { every: 28_800_000 });
      expect(await queue.getJobSchedulersCount()).toBe(1);
      await queue.removeJobScheduler('stable');
      await queueEvents.waitUntilReady();
      const jobs = await Promise.all([queue.add('a', {}), queue.add('b', {}), queue.add('c', {})]);
      await Promise.all(jobs.map((job) => job.waitUntilFinished(queueEvents, 5000)));
      expect(maxRunning).toBe(1);
    } finally {
      await Promise.all(workers.map((w) => w.close()));
      await queueEvents.close();
      await queue.obliterate({ force: true });
      await queue.close();
    }
  }, 15_000);
});
