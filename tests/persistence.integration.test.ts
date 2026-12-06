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
import { OAuth2Client } from 'google-auth-library';
import { GmailClient, newOAuthClient } from '../src/integrations/gmail/gmail.client.js';
import { GmailSync, MongoGmailSyncStore } from '../src/integrations/gmail/gmail.sync.js';
import { decrypt } from '../src/utils/encryption.js';
import { GmailOAuth } from '../src/integrations/gmail/gmail.oauth.js';
import { AssistantService } from '../src/ai/assistant.service.js';
import { ToolExecutor } from '../src/ai/tools/tool.executor.js';
import { createToolRegistry } from '../src/ai/tools/tool.registry.js';
import { OpenAIProvider } from '../src/ai/providers/openai.provider.js';
import { append, lookup } from '../src/conversation/message.repository.js';
import { SessionService } from '../src/conversation/session.service.js';
import { Conversation } from '../src/models/Conversation.model.js';
import { StoredMessage } from '../src/models/Message.model.js';
import type OpenAI from 'openai';
import { Telegram } from 'telegraf';
import type { Update } from 'telegraf/types';
import { createBot } from '../src/bot/telegram.bot.js';
const enabled = process.env.RUN_INTEGRATION_TESTS === 'true';
const models = [
  Conversation,
  StoredMessage,
  Event,
  Briefing,
  Delivery,
  Integration,
  Preference,
  WebhookReceipt,
];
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
      session: vi.fn(async () => 'Active session'),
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
      for (const command of ['new', 'end', 'session']) {
        await bot.handleUpdate(update('/' + command, 123, 7));
        expect(services.session).toHaveBeenCalledWith(
          command,
          { userId: 123, chatId: 123, chatType: 'private' },
          7,
        );
      }
      await bot.handleUpdate(update('Explain the issue', 123, 4));
      expect(services.chat).toHaveBeenCalledWith(
        'Explain the issue',
        {
          userId: 123,
          chatId: 123,
          chatType: 'private',
        },
        4,
      );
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
  it('accepts signed PR, workflow and deployment webhooks and deduplicates resource versions', async () => {
    const app = createApp({
      ready: async () => true,
      githubRouter: githubRouter('secret', ['owner/repo'], events),
    });
    const date = '2026-11-17T12:00:00Z';
    const deployment = { id: 4, environment: 'local', created_at: date };
    const fixtures = [
      {
        kind: 'pull_request',
        payload: {
          pull_request: {
            id: 2,
            number: 2,
            title: 'Fixture PR',
            state: 'open',
            created_at: date,
            updated_at: date,
          },
        },
        type: 'github.pull_request',
      },
      {
        kind: 'workflow_run',
        payload: {
          workflow_run: {
            id: 3,
            name: 'Build',
            status: 'completed',
            conclusion: 'failure',
            updated_at: date,
          },
        },
        type: 'github.workflow',
      },
      { kind: 'deployment', payload: { deployment }, type: 'github.deployment' },
      {
        kind: 'deployment_status',
        payload: { deployment, deployment_status: { id: 5, state: 'success', created_at: date } },
        type: 'github.deployment_status',
      },
    ];
    for (const [i, fixture] of fixtures.entries()) {
      const body = JSON.stringify({ repository: { full_name: 'owner/repo' }, ...fixture.payload });
      const signature = 'sha256=' + createHmac('sha256', 'secret').update(body).digest('hex');
      for (const suffix of ['first', 'same-resource'])
        await request(app)
          .post('/webhooks/github')
          .set('Content-Type', 'application/json')
          .set('X-GitHub-Event', fixture.kind)
          .set('X-GitHub-Delivery', `delivery-${i}-${suffix}`)
          .set('X-Hub-Signature-256', signature)
          .send(body)
          .expect(202);
      expect(await Event.countDocuments({ type: fixture.type })).toBe(1);
    }
    expect(await Event.countDocuments()).toBe(4);
    const denied = JSON.stringify({ repository: { full_name: 'other/repo' }, deployment });
    await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'deployment')
      .set('X-GitHub-Delivery', 'denied')
      .set(
        'X-Hub-Signature-256',
        'sha256=' + createHmac('sha256', 'secret').update(denied).digest('hex'),
      )
      .send(denied)
      .expect(403);
    expect(await Event.countDocuments()).toBe(4);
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
  it('reports a failed recent synchronization as failed, not synchronized', async () => {
    await Integration.create({
      key: 'gmail',
      source: 'gmail',
      status: 'error',
      lastSyncedAt: new Date(),
      errorCode: 'GMAIL_SYNC_FAILED',
    });
    const statuses = await sourceStatuses({ ...env, ENABLE_GMAIL: true });
    expect(statuses.find((s) => s.source === 'gmail')).toMatchObject({
      status: 'error',
      detail: expect.stringContaining('failed'),
    });
  });
  it('persists local HTTP failures, timeout, escalation and recovery without duplicate alerts', async () => {
    const { default: http } = await import('node:http');
    let mode = 'healthy';
    let calls = 0;
    const server = http.createServer((_req, res) => {
      calls++;
      if (mode === 'timeout') return;
      res.statusCode = mode === 'healthy' ? 200 : 503;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const app = applicationSchema.parse({
      id: 'real-local',
      name: 'Local fixture',
      url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      allowPrivateNetwork: true,
      timeoutMs: 150,
    });
    try {
      await monitorApplications([app], events);
      expect(await Event.countDocuments()).toBe(0);
      mode = 'failed';
      await monitorApplications([app], events);
      // Each call reloads state from MongoDB, just as after a process restart.
      await monitorApplications([app], new EventRepository());
      mode = 'timeout';
      await monitorApplications([app], new EventRepository());
      await monitorApplications([app], new EventRepository());
      const failure = await Integration.findOne({ key: 'monitoring:real-local' }).lean();
      expect(failure?.state).toMatchObject({ health: 'unhealthy', failures: 4, reason: 'TIMEOUT' });
      expect(Number(failure?.state.latencyMs)).toBeGreaterThanOrEqual(100);
      expect(await Event.countDocuments()).toBe(2);
      mode = 'healthy';
      await monitorApplications([app], new EventRepository());
      await monitorApplications([app], new EventRepository());
      expect(await Event.distinct('type')).toEqual(
        expect.arrayContaining([
          'monitoring.incident',
          'monitoring.repeated_failure',
          'monitoring.recovery',
        ]),
      );
      expect(await Event.countDocuments()).toBe(3);
      expect(
        (await Integration.findOne({ key: 'monitoring:real-local' }).lean())?.state,
      ).toMatchObject({ health: 'healthy', failures: 0, statusCode: 200 });
      const previousCalls = calls;
      await monitorApplications(
        [{ ...app, id: 'blocked-local', allowPrivateNetwork: false }],
        events,
      );
      expect(calls).toBe(previousCalls);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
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
  it('completes mocked OAuth, encrypts the refresh token, rejects replay and a different mailbox', async () => {
    const configured = {
      ...env,
      ENABLE_GMAIL: true,
      GOOGLE_CLIENT_ID: 'fixture-client',
      GOOGLE_CLIENT_SECRET: 'fixture-secret',
      GOOGLE_REDIRECT_URI: 'http://localhost:3000/oauth/google/callback',
      GMAIL_ACCOUNT_EMAIL: 'owner@example.com',
      ENCRYPTION_KEY: 'ab'.repeat(32),
    };
    const oauth = new GmailOAuth(configured, redis);
    const token = vi.spyOn(OAuth2Client.prototype, 'getToken').mockResolvedValue({
      tokens: { access_token: 'fixture-access', refresh_token: 'fixture-refresh' },
      res: null,
    } as never);
    const profile = vi
      .spyOn(GmailClient.prototype, 'profile')
      .mockResolvedValue({ emailAddress: 'owner@example.com', historyId: '100' });
    try {
      const app = createApp({ ready: async () => true, oauthRouter: oauth.router() });
      const url = new URL(await oauth.authorizationLink());
      const query = { state: url.searchParams.get('state'), code: 'fixture-code' };
      await request(app).get('/oauth/google/callback').query(query).expect(200);
      const saved = await Integration.findOne({ key: 'gmail' })
        .select('+encryptedCredentials')
        .lean();
      expect(decrypt(saved!.encryptedCredentials!, configured.ENCRYPTION_KEY)).toBe(
        'fixture-refresh',
      );
      expect(
        (await Integration.findOne({ key: 'gmail' }).lean())?.encryptedCredentials,
      ).toBeUndefined();
      expect(token.mock.calls[0]?.[0]).toMatchObject({
        code: 'fixture-code',
        codeVerifier: expect.any(String),
      });
      await request(app).get('/oauth/google/callback').query(query).expect(400);
      expect(token).toHaveBeenCalledOnce();
      profile.mockResolvedValue({ emailAddress: 'different@example.com', historyId: '200' });
      const wrong = new URL(await oauth.authorizationLink());
      await request(app)
        .get('/oauth/google/callback')
        .query({ state: wrong.searchParams.get('state'), code: 'fixture-code' })
        .expect(403);
      expect((await Integration.findOne({ key: 'gmail' }).lean())?.accountId).toBe(
        'owner@example.com',
      );
    } finally {
      token.mockRestore();
      profile.mockRestore();
    }
  });
  it('refreshes through the Google SDK and only reads Gmail metadata with the refreshed token', async () => {
    const auth = newOAuthClient({
      ...env,
      GOOGLE_CLIENT_ID: 'client',
      GOOGLE_CLIENT_SECRET: 'secret',
    });
    auth.setCredentials({ refresh_token: 'fixture-refresh' });
    const exchange = vi.spyOn(auth.transporter, 'request').mockResolvedValue({
      data: { access_token: 'fixture-access', expires_in: 3600, token_type: 'Bearer' },
    } as never);
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ emailAddress: 'owner@example.com', historyId: '100' })),
    );
    const client = new GmailClient(auth, fetcher);
    await client.profile();
    await client.profile();
    expect(exchange).toHaveBeenCalledOnce();
    expect(exchange.mock.calls[0]?.[0]).toMatchObject({
      url: 'https://oauth2.googleapis.com/token',
      method: 'POST',
    });
    expect(String(exchange.mock.calls[0]?.[0]?.data)).toContain('grant_type=refresh_token');
    expect(fetcher).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: '/gmail/v1/users/me/profile' }),
      expect.objectContaining({
        headers: { Authorization: 'Bearer fixture-access' },
        redirect: 'error',
      }),
    );
    for (const call of fetcher.mock.calls)
      expect((call as unknown[])[1]).not.toHaveProperty('method'); // GET default; no mutation endpoints.
    exchange.mockRestore();
  });
  it('persists Gmail incremental sync, deduplication, unread changes and a visible failure without cursor loss', async () => {
    const client = {
      profile: vi.fn(async () => ({ emailAddress: 'owner@example.com', historyId: '100' })),
      list: vi.fn(async () => ({ messages: [{ id: 'mail-1' }] })),
      message: vi.fn(async () => ({
        id: 'mail-1',
        threadId: 'thread-1',
        snippet: 'Fixture snippet',
        labelIds: ['UNREAD'],
        internalDate: '1700000000000',
      })),
      history: vi.fn(async () => ({
        historyId: '200',
        history: [
          {
            messagesAdded: [{ message: { id: 'mail-1' } }],
            labelsAdded: [],
            labelsRemoved: [],
            messagesDeleted: [],
          },
        ],
      })),
    };
    const run = () =>
      new GmailSync(client, new MongoGmailSyncStore(new EventRepository()), 7).run();
    await run();
    await run();
    expect(await Event.countDocuments()).toBe(1);
    expect((await Integration.findOne({ key: 'gmail' }).lean())?.cursor).toBe('200');
    client.message.mockResolvedValue({
      id: 'mail-1',
      threadId: 'thread-1',
      snippet: 'Fixture snippet',
      labelIds: [],
      internalDate: '1700000000000',
    });
    await run();
    expect((await Event.findOne().lean())?.metadata.unread).toBe(false);
    client.history.mockRejectedValue(new Error('Synthetic provider outage'));
    await expect(run()).rejects.toThrow();
    expect(await Integration.findOne({ key: 'gmail' }).lean()).toMatchObject({
      cursor: '200',
      status: 'error',
      errorCode: 'GMAIL_SYNC_FAILED',
    });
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
      new OpenAIProvider(
        { responses: { create } } as unknown as OpenAI,
        'gpt-4.1-mini',
        90000,
        2000,
      ),
      env,
      new ToolExecutor(registry, 123),
      new SessionService(env, redis),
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
  it('recovers interrupted migration, resumes durable turns and serializes conflicting updates', async () => {
    const actor = { userId: 123, chatId: 123, chatType: 'private' };
    const pref = await Preference.create({
      ownerId: 123,
      chatId: 123,
      timezone: 'UTC',
      history: [
        { role: 'user', content: 'synthetic legacy one' },
        { role: 'assistant', content: 'synthetic legacy two' },
      ],
    });
    const sessions = new SessionService(env, redis);
    const session = await sessions.resume();
    const scope = { ownerId: 123, conversationId: session._id };
    await append(scope, 'user', 'synthetic legacy one', 'legacy:' + pref._id + ':0', 0);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((r) => (entered = r));
    const gate = new Promise<void>((r) => (release = r));
    const generate = vi.fn(async () => {
      entered();
      await gate;
      return { role: 'assistant' as const, content: 'persisted reply' };
    });
    const provider = {
      model: 'fixture',
      generate,
      capabilities: async () => ({ tools: true, structured: true }),
    };
    const assistant = new AssistantService(
      provider,
      env,
      new ToolExecutor(new Map(), 123),
      sessions,
    );
    const first = assistant.respond('test turn', actor, '10');
    await started;
    try {
      expect(await assistant.respond('test turn', actor, '10')).toContain('previous request');
      expect(await sessions.command('end', actor, 11)).toContain('previous request');
    } finally {
      release();
    }
    expect(await first).toBe('persisted reply');
    const restored = new SessionService(env, redis);
    expect((await restored.active())?._id).toBe(session._id);
    const again = new AssistantService(provider, env, new ToolExecutor(new Map(), 123), restored);
    expect(await again.respond('test turn', actor, '10')).toBe('persisted reply');
    expect(generate).toHaveBeenCalledOnce();
    expect((await StoredMessage.find(scope).sort({ sequence: 1 })).map((m) => m.content)).toEqual([
      'synthetic legacy one',
      'synthetic legacy two',
      'test turn',
      'persisted reply',
    ]);
    expect((await Preference.findById(pref._id))?.history).toHaveLength(2);
    await expect(restored.command('end', { ...actor, userId: 2 }, 11)).rejects.toThrow();
    expect(await restored.command('new', actor, 11)).toContain('fresh');
    const next = await restored.active();
    expect(next?._id).not.toBe(session._id);
    expect(await restored.command('new', actor, 11)).toContain('already handled');
    expect((await restored.active())?._id).toBe(next?._id);
    expect(await restored.command('end', actor, 12)).toContain('closed');
    expect(await restored.command('session', actor, 13)).toContain('No active');
    expect(await again.respond('fresh turn', actor, '14')).toBe('persisted reply');
    expect(await Conversation.countDocuments({ ownerId: 123, status: 'active' })).toBe(1);
    expect(await Conversation.countDocuments({ ownerId: 123, status: 'closed' })).toBe(2);
  });
  it('fences stale responses after a lost lease and scopes retention and lookups to the owner', async () => {
    const first = await Conversation.create({ ownerId: 123 });
    const second = await Conversation.create({ ownerId: 456 });
    const scope = { ownerId: 123, conversationId: first._id };
    const incoming = await append(scope, 'user', 'old turn', '40', 0, { expectedSequence: 0 });
    const later = await append(scope, 'user', 'new turn', '41', 2, {
      expectedSequence: incoming.sequence,
    });
    await expect(
      append(scope, 'assistant', 'stale response', '40', 0, {
        expectedSequence: incoming.sequence,
      }),
    ).rejects.toThrow('SESSION_CHANGED');
    await append({ ownerId: 456, conversationId: second._id }, 'user', 'other owner', '40', 0);
    expect((await lookup(123, '40', 'user'))?.content).toBe('old turn');
    expect((await lookup(456, '40', 'user'))?.content).toBe('other owner');
    expect(await lookup(123, '40', 'assistant')).toBeNull();
    expect(later.expiresAt?.getTime()).toBeGreaterThan(Date.now() + 86400000);
    expect(incoming.expiresAt).toBeUndefined();
  });
  it('replays an interrupted session transition and isolates owner records', async () => {
    await Preference.create({
      ownerId: 123,
      chatId: 123,
      timezone: 'UTC',
      historyMigrated: true,
      pendingSession: { messageId: 20, previous: 'old-session', next: 'new-session' },
    });
    await Conversation.create({ _id: 'old-session', ownerId: 123, status: 'closed' });
    await Conversation.create({ ownerId: 124 });
    const sessions = new SessionService(env, redis);
    expect(
      await sessions.command('session', { userId: 123, chatId: 123, chatType: 'private' }, 21),
    ).toContain('new-session');
    await expect(Conversation.create({ ownerId: 123, status: 'active' })).rejects.toMatchObject({
      code: 11000,
    });
    await expect(
      sessions.locked({ userId: 123, chatId: 123, chatType: 'private' }, async () => {
        throw new Error('test failure');
      }),
    ).rejects.toThrow('test failure');
    expect(await redis.exists('callbot:conversation:123')).toBe(0);
    expect(await Conversation.countDocuments({ ownerId: 124, status: 'active' })).toBe(1);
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
