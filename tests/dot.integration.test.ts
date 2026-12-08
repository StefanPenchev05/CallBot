import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Telegram } from 'telegraf';
import { telegramVoice } from '../src/voice/transport.js';
import { run, wav } from '../src/voice/audio.js';
import mongoose from 'mongoose';
import { Redis } from 'ioredis';
import request from 'supertest';
import { generateKeyPair, SignJWT } from 'jose';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHmac } from 'node:crypto';
import { parseEnv } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import { dotIngress, dotMcp } from '../src/dot/mcp.js';
import { dotResponder, EventBridge, eventName } from '../src/dot/bridge.js';
import { Queue } from 'bullmq';
import { startNotificationWorker } from '../src/dot/notification-worker.js';
import {
  Notice,
  Dispatch,
  Notifications,
  notificationInput,
  quiet,
} from '../src/dot/notifications.js';
import { DotReceipt, DotSubscription } from '../src/dot/models.js';
import { Conversation } from '../src/models/Conversation.model.js';
import { Preference } from '../src/models/Preference.model.js';
import { VoiceConversation } from '../src/voice/conversation.js';
import { VoiceJob } from '../src/models/VoiceJob.model.js';
import { createBot } from '../src/bot/telegram.bot.js';
import type { Update } from 'telegraf/types';
import { StoredMessage } from '../src/models/Message.model.js';
import { SessionService } from '../src/conversation/session.service.js';
import { createProvider } from '../src/ai/providers/provider.factory.js';
const tunnelPath = '/v1/mcp/tunnel_' + 'a'.repeat(32);
const settings = {
  MONGODB_URI: 'mongodb://localhost/test',
  REDIS_URL: 'redis://localhost',
  TELEGRAM_OWNER_ID: '13',
  TELEGRAM_BOT_TOKEN: 'test',
  ENABLE_DOT_MCP: 'true',
  DOT_MCP_RESOURCE: 'https://callbot.example' + tunnelPath,
  DOT_MCP_LOCAL_PORT: '3036',
  DOT_OAUTH_ISSUER: 'https://issuer.example',
  DOT_OAUTH_JWKS_URL: 'https://issuer.example/keys',
  DOT_OAUTH_SUBJECT: 'owner',
  DOT_CALLBACK_ORIGIN: 'https://callback.example',
  ENCRYPTION_KEY: 'a'.repeat(64),
};
const env = parseEnv(settings);
it('preserves canonical direct and hosted resources and rejects ambiguous audiences', () => {
  const origin = 'https://callbot.example';
  for (const path of ['/mcp', tunnelPath, tunnelPath.replace('tunnel_', 'tunnel_ab12_')]) {
    expect(parseEnv({ ...settings, DOT_MCP_RESOURCE: origin + path }).DOT_MCP_RESOURCE).toBe(
      origin + path,
    );
  }
  for (const value of [
    'http://callbot.example/mcp',
    'https://localhost/mcp',
    'https://127.0.0.1/mcp',
    'https://[::1]/mcp',
    'https://user@callbot.example/mcp',
    origin + '/v1/mcp/tunnel_',
    origin + '/a/../mcp',
    origin + tunnelPath + '/',
    origin + tunnelPath + '/mcp',
    origin + tunnelPath + '?',
    origin + tunnelPath + '#',
    origin + tunnelPath + ' ',
  ]) {
    expect(() => parseEnv({ ...settings, DOT_MCP_RESOURCE: value })).toThrow();
  }
});
it('defaults to Dot and refuses to construct a standalone provider', () => {
  expect(env.ASSISTANT_MODE).toBe('dot');
  expect(() => createProvider(env)).toThrow('FALLBACK_MODE_REQUIRED');
});
it('records only the candidate origin and sends nothing before pinning', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dot-pin-'));
  const post = vi.fn();
  const bridge = new EventBridge(
    { ...env, DOT_CALLBACK_ORIGIN: undefined, DOT_MCP_TLS_DIR: dir },
    vi.fn(),
    post,
  );
  const secret = 'whsec_' + Buffer.alloc(32, 3).toString('base64');
  const expires = Math.floor(Date.now() / 1000) + 60;
  try {
    await expect(
      bridge.subscribe('https://user@callback.example/hidden', secret, 1000, expires),
    ).rejects.toThrow('DOT_DESTINATION_BLOCKED');
    await expect(
      bridge.subscribe('https://callback.example/hidden?key=private', secret, 1000, expires),
    ).rejects.toThrow('DOT_CALLBACK_PIN_REQUIRED');
    const file = join(dir, 'callback-origin.candidate');
    expect(await readFile(file, 'utf8')).toBe('https://callback.example\n');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(post).not.toHaveBeenCalled();
  } finally {
    await rm(dir, { recursive: true });
  }
});
describe.skipIf(process.env.RUN_INTEGRATION_TESTS !== 'true')(
  'authenticated CallBot MCP feasibility',
  () => {
    const db = 'dot_' + randomUUID().replaceAll('-', '') + '_test';
    let redis: Redis;
    let opus: Buffer;
    beforeAll(async () => {
      opus = await run(
        env.FFMPEG_EXECUTABLE,
        ['-f', 'wav', '-i', 'pipe:0', '-c:a', 'libopus', '-f', 'ogg', 'pipe:1'],
        wav(Buffer.alloc(3200)),
        32000,
        AbortSignal.timeout(5000),
      );
      await mongoose.connect(process.env.TEST_MONGODB_URI ?? 'mongodb://localhost:27018/test', {
        dbName: db,
      });
      await Promise.all([
        Notice.init(),
        Dispatch.init(),
        DotReceipt.init(),
        DotSubscription.init(),
        Preference.init(),
        StoredMessage.init(),
        Conversation.init(),
      ]);
      redis = new Redis(process.env.TEST_REDIS_URL ?? 'redis://localhost:6380');
      await Preference.create({ ownerId: 13, chatId: 13, timezone: 'UTC' });
    });
    afterAll(async () => {
      await redis?.quit();
      if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    });
    it('requires an owner access token, persists one notification and correlates an asynchronous answer', async () => {
      const keys = await generateKeyPair('RS256');
      const token = (subject: string, scope: string, audience = env.DOT_MCP_RESOURCE!) =>
        new SignJWT({ scope })
          .setProtectedHeader({ alg: 'RS256' })
          .setSubject(subject)
          .setIssuer(env.DOT_OAUTH_ISSUER!)
          .setAudience(audience)
          .setExpirationTime('5m')
          .sign(keys.privateKey);
      const bearer = await token('owner', 'callbot:bridge');
      const send = vi.fn(async () => ({ message_id: 123 }));
      const secret = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
      let eventId = '';
      const bridge = new EventBridge(env, send, async (_url, headers, body) => {
        const expected = createHmac('sha256', Buffer.alloc(32, 7))
          .update(headers['webhook-id'] + '.' + headers['webhook-timestamp'] + '.' + body)
          .digest('base64');
        expect(headers['webhook-signature']).toBe('v1,' + expected);
        const data = JSON.parse(body);
        if (data.type === 'verification')
          return { status: 200, body: JSON.stringify({ challenge: data.challenge }) };
        expect(data.data.text).toBe('synthetic owner question');
        eventId = data.data.requestId;
        return { status: 202, body: '' };
      });
      const ingress = dotIngress(dotMcp(env, bridge, async () => keys.publicKey));
      for (const path of ['/health/ready', '/health/live', '/webhooks/telegram', '/.env', '/ui']) {
        expect((await request(ingress).get(path)).status).toBe(404);
      }
      const challenge = await request(ingress).post('/mcp');
      expect(challenge.status).toBe(401);
      expect(challenge.headers['www-authenticate']).toContain(
        'resource_metadata="http://127.0.0.1:3036/.well-known/oauth-protected-resource/mcp"',
      );
      const notices = new Notifications(
        { ...env, KOKORO_MODEL_DIR: '/fixture' },
        {
          text: vi.fn(async () => 9),
          voice: vi.fn(async () => 10),
          synthesize: vi.fn(async () => opus),
        },
      );
      const app = createApp({
        ready: async () => true,
        dotRouter: dotMcp(env, bridge, async () => keys.publicKey, notices),
      });
      const rpc = (method: string, params: object = {}, access = bearer) =>
        request(app)
          .post('/mcp')
          .set('Authorization', 'Bearer ' + access)
          .send({ jsonrpc: '2.0', id: 1, method, params });
      expect((await rpc('tools/list', {}, 'invalid')).status).toBe(401);
      for (const audience of [
        env.DOT_MCP_RESOURCE!.slice(0, -1) + 'b',
        env.DOT_MCP_RESOURCE! + '/mcp',
        'https://callbot.example/mcp',
      ]) {
        expect(
          (await rpc('tools/list', {}, await token('owner', 'callbot:bridge', audience))).status,
        ).toBe(401);
      }
      expect((await rpc('tools/list', {}, await token('other', 'callbot:bridge'))).status).toBe(
        401,
      );
      expect((await rpc('tools/list', {}, await token('owner', 'other'))).status).toBe(403);
      expect(
        (await rpc('initialize', { protocolVersion: '2025-03-26' })).body.result.capabilities,
      ).toHaveProperty('events');
      expect(
        (await request(app).get('/.well-known/oauth-protected-resource/mcp')).body.resource,
      ).toBe(env.DOT_MCP_RESOURCE);
      expect(
        (await rpc('tools/list')).body.result.tools.map((tool: { name: string }) => tool.name),
      ).toEqual([
        'send_test_notification',
        'return_turn_response',
        'delivery_status',
        'send_notification',
        'send_voice_briefing',
        'get_delivery_status',
        'cancel_pending_notification',
      ]);
      expect((await rpc('events/list')).body.result.events[0].name).toBe(eventName);
      const invoke = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
      const custom = { requestId: 'custom', source: 'email', title: 'Synthetic', message: 'Test' };
      expect((await invoke('send_notification', { ...custom, chatId: 13 })).body.error.code).toBe(
        -32602,
      );
      expect(
        (
          await rpc(
            'tools/call',
            { name: 'send_notification', arguments: custom },
            await token('other', 'callbot:bridge'),
          )
        ).status,
      ).toBe(401);
      expect(await Notice.countDocuments({ id: 'custom' })).toBe(0);
      expect((await invoke('send_notification', custom)).body.result).toBeTruthy();
      await notices.tick();
      expect(await notices.status('custom')).toMatchObject({
        text: { state: 'delivered', telegramMessageId: 9 },
      });
      expect(
        (
          await invoke('send_voice_briefing', {
            ...custom,
            requestId: 'wrong',
            deliveryMode: 'text',
          })
        ).body.error.code,
      ).toBe(-32602);
      expect(
        (await invoke('send_voice_briefing', { ...custom, requestId: 'custom-voice' })).body.result,
      ).toBeTruthy();
      await notices.tick();
      const status = (await invoke('get_delivery_status', { requestId: 'custom-voice' })).body
        .result.content[0].text;
      expect(JSON.parse(status)).toMatchObject({
        voice: { state: 'delivered', telegramMessageId: 10 },
      });
      await invoke('send_notification', { ...custom, requestId: 'cancel-me' });
      const cancelled = (await invoke('cancel_pending_notification', { requestId: 'cancel-me' }))
        .body.result.content[0].text;
      expect(JSON.parse(cancelled)).toMatchObject({ text: { state: 'cancelled' } });
      const args = { requestId: 'synthetic-test' };
      await invoke('send_test_notification', args);
      await invoke('send_test_notification', args);
      expect(send).toHaveBeenCalledOnce();
      expect((await DotReceipt.findOne({ id: args.requestId }))?.state).toBe('delivered');
      const destination = {
        name: eventName,
        arguments: {},
        delivery: { mode: 'webhook', url: 'https://callback.example/private', secret },
      };
      expect((await rpc('events/subscribe', destination)).body.result.id).toBeTruthy();
      const saved = await DotSubscription.findOne().lean();
      expect(JSON.stringify(saved)).not.toContain(secret);
      expect(JSON.stringify(saved)).not.toContain('/private');
      const responder = dotResponder(env, new SessionService(env, redis), bridge);
      const result = responder.respond(
        'synthetic owner question',
        { userId: 13, chatId: 13, chatType: 'private' },
        '15',
      );
      await vi.waitFor(() => expect(eventId).not.toBe(''));
      expect(
        (
          await invoke('return_turn_response', {
            requestId: eventId,
            answer: 'synthetic Dot fixture answer',
          })
        ).body.result,
      ).toBeTruthy();
      expect(await result).toBe('synthetic Dot fixture answer');
      const timing = await DotReceipt.findOne({ id: eventId }).lean();
      expect(timing).toMatchObject({
        transportId: '15',
        eventStartedAt: expect.any(Date),
        acknowledgedAt: expect.any(Date),
        replyAt: expect.any(Date),
      });
      expect((await StoredMessage.findOne({ ownerId: 13, role: 'assistant' }))?.model).toBe(
        'personal-dot',
      );
      expect(
        (await invoke('return_turn_response', { requestId: eventId, answer: 'late' })).body.error,
      ).toBeTruthy();
      expect((await rpc('events/subscribe', destination)).body.result.id).toBe(saved!.identity);
      await rpc('events/unsubscribe', destination);
      expect(await DotSubscription.countDocuments()).toBe(0);
    });
    const payload = (id: string) =>
      notificationInput.parse({
        requestId: id,
        source: 'email',
        title: 'Synthetic',
        message: 'Read issue #42.',
      });
    const media = () => ({
      text: vi.fn(async (_text: string) => 71),
      voice: vi.fn(async (_audio: Buffer) => 72),
      synthesize: vi.fn(async (_text: string) => opus),
    });
    it('sends independent text and voice receipts with durable request and event deduplication', async () => {
      const io = media(),
        local = { ...env, KOKORO_MODEL_DIR: '/fixture' };
      const service = new Notifications(local, io);
      const input = {
        ...payload('combined'),
        deliveryMode: 'both' as const,
        relatedEventId: 'event',
      };
      await Promise.all([service.enqueue(input), service.enqueue(input)]);
      await expect(service.enqueue({ ...input, title: 'changed' })).rejects.toThrow(
        'REQUEST_CONFLICT',
      );
      expect(await service.enqueue({ ...input, requestId: 'other-id' })).toMatchObject({
        requestId: 'combined',
      });
      await service.tick();
      await new Notifications(local, io).tick();
      expect(io.text).toHaveBeenCalledOnce();
      expect(io.synthesize).toHaveBeenCalledWith(
        'Synthetic\nRead issue forty two.',
        expect.any(Function),
      );
      expect(io.voice).toHaveBeenCalledWith(opus);
      expect(await service.status('combined')).toMatchObject({
        text: { state: 'delivered', telegramMessageId: 71 },
        voice: { state: 'delivered', telegramMessageId: 72 },
      });
    });
    it('handles expiry, cancellation, rate limits, retries and unknown outcomes after interruption', async () => {
      await Dispatch.deleteMany({});
      const io = media(),
        local = { ...env, NOTICE_RATE_PER_MINUTE: 1 };
      const service = new Notifications(local, io);
      await service.enqueue(payload('expire'));
      await Notice.updateOne({ id: 'expire' }, { $set: { expires: new Date(0) } });
      await service.enqueue(payload('cancel'));
      await service.cancel('cancel');
      await service.enqueue(payload('restart'));
      await Notice.updateOne(
        { id: 'restart' },
        { $set: { 'text.state': 'sending', 'text.started': new Date(0) } },
      );
      await service.enqueue(payload('retry'));
      io.text.mockRejectedValueOnce({
        response: { error_code: 429, parameters: { retry_after: 1 } },
      });
      await service.tick();
      expect(await service.status('expire')).toMatchObject({ text: { state: 'expired' } });
      expect(await service.status('cancel')).toMatchObject({ text: { state: 'cancelled' } });
      expect(await service.status('restart')).toMatchObject({
        text: { state: 'delivery_unknown' },
      });
      expect(await service.status('retry')).toMatchObject({ text: { state: 'pending' } });
      await Notice.updateOne({ id: 'retry' }, { $unset: { 'text.next': 1 } });
      await service.tick();
      expect(io.text).toHaveBeenCalledTimes(1);
      await Dispatch.deleteMany({});
      await service.tick();
      expect(io.text).toHaveBeenCalledTimes(2);
      await Dispatch.deleteMany({});
      await service.enqueue(payload('timeout'));
      io.text.mockRejectedValueOnce(new Error('timeout'));
      await service.tick();
      await service.tick();
      expect(await service.status('timeout')).toMatchObject({
        text: { state: 'delivery_unknown' },
      });
    });
    it('honours quiet hours, explicit urgent exceptions, policy modes and low priority digests', async () => {
      await Dispatch.deleteMany({});
      const io = media(),
        local = {
          ...env,
          NOTICE_QUIET_HOURS: '00:00-00:00',
          NOTICE_PRIORITY_MODES: 'text,text,voice,text',
          NOTICE_URGENT_OVERRIDE: true,
          KOKORO_MODEL_DIR: '/test',
        };
      const service = new Notifications(local, io);
      await service.enqueue({ ...payload('quiet'), priority: 'high' });
      await service.enqueue({ ...payload('urgent'), priority: 'urgent' });
      await service.tick();
      await service.tick();
      expect(io.text).toHaveBeenCalledOnce();
      expect(io.voice).not.toHaveBeenCalled();
      expect(await service.status('quiet')).toMatchObject({
        text: { state: 'unused' },
        voice: { state: 'pending' },
      });
      await service.cancel('quiet');
      const digest = new Notifications({ ...env, NOTICE_AGGREGATE_SECONDS: 60 }, io);
      for (const id of ['one', 'two'])
        await digest.enqueue({ ...payload(id), title: id, priority: 'low' });
      await digest.tick();
      expect(io.text).toHaveBeenCalledOnce();
      await Notice.updateMany({ id: { $in: ['one', 'two'] } }, { $set: { due: new Date(0) } });
      await digest.tick();
      expect(io.text.mock.calls.at(-1)?.[0]).toContain('two');
      expect(io.text.mock.calls.at(-1)?.[0]).toContain('one');
      expect(await digest.status('two')).toMatchObject({ text: { state: 'delivered' } });
      expect(
        quiet(
          { ...env, USER_TIMEZONE: 'Europe/Luxembourg', NOTICE_QUIET_HOURS: '22:00-07:00' },
          'normal',
          new Date('2026-06-01T21:00:00Z'),
        ),
      ).toBe(true);
    });
    it('correlates an owner decision and delivers a late signed-event response after restart', async () => {
      await Dispatch.deleteMany({});
      const io = media(),
        service = new Notifications(env, io);
      await service.enqueue({
        ...payload('atlas'),
        decisionRequested: true,
        relatedEventId: 'mail42',
      });
      await service.tick();
      const sessionService = new SessionService(env, redis),
        actor = { userId: 13, chatId: 13, chatType: 'private' };
      const posts: Record<string, string>[] = [];
      const bridge = new EventBridge(env, vi.fn(), async (_url, _headers, body) => {
        const event = JSON.parse(body);
        if (event.type === 'verification')
          return { status: 200, body: JSON.stringify({ challenge: event.challenge }) };
        posts.push(event.data);
        return { status: 202, body: '' };
      });
      const sub = await bridge.subscribe(
        'https://callback.example/test',
        'whsec_' + Buffer.alloc(32, 3).toString('base64'),
        60000,
        Math.floor(Date.now() / 1000) + 100,
      );
      const answer = dotResponder({ ...env, LLM_TIMEOUT_MS: 700 }, sessionService, bridge);
      expect(await answer.respond('yes', actor, '421')).toContain('Which notification');
      expect(posts).toHaveLength(0);
      expect(
        await answer.respond('Please prepare a draft.', actor, '422', undefined, true, 71),
      ).toContain('later reply');
      expect(posts[0]).toMatchObject({
        decision: { notificationId: 'atlas', relatedEventId: 'mail42', source: 'email' },
      });
      const turnId = posts[0]!.requestId!;
      expect(await bridge.reply(turnId, 'Draft prepared for your review.')).toMatchObject({
        status: 'received',
      });
      const recovered = new EventBridge(env, vi.fn());
      await recovered.forwardLate(service);
      await recovered.forwardLate(service);
      await service.tick();
      expect(io.text.mock.calls.at(-1)?.[0]).toContain('Draft prepared');
      expect(await service.status('late_' + turnId)).toMatchObject({
        text: { state: 'delivered' },
      });
      const receipt = await DotReceipt.findOne({ id: turnId }).lean();
      await DotReceipt.create({
        owner: 13,
        id: 'stale',
        kind: 'turn',
        state: 'accepted',
        session: receipt!.session,
        sequence: receipt!.sequence,
        transportId: '423',
        subscription: sub.id,
        expires: new Date(Date.now() + 60000),
      });
      await sessionService.command('new', actor, 500);
      await expect(bridge.reply('stale', 'wrong session')).rejects.toThrow('DOT_REQUEST_CLOSED');
    });
    it('recovers signed publication after expiry and reauthorization with the original event ID', async () => {
      await DotSubscription.deleteMany({});
      const actor = { userId: 13, chatId: 13, chatType: 'private' },
        events: string[] = [];
      const bridge = new EventBridge(env, vi.fn(), async (_url, _headers, body) => {
        const data = JSON.parse(body);
        if (data.type === 'verification')
          return { status: 200, body: JSON.stringify({ challenge: data.challenge }) };
        events.push(data.eventId);
        return { status: 202, body: '' };
      });
      const grant = () =>
        bridge.subscribe(
          'https://callback.example/renew',
          'whsec_' + Buffer.alloc(32, 7).toString('base64'),
          60000,
          Math.floor(Date.now() / 1000) + 120,
        );
      await grant();
      await DotSubscription.updateOne({ owner: 13 }, { $set: { expires: new Date(0) } });
      const result = await dotResponder(env, new SessionService(env, redis), bridge).respond(
        'Synthetic retry',
        actor,
        '801',
      );
      expect(result).toContain('no active');
      expect(events).toHaveLength(0);
      await grant();
      await DotReceipt.updateOne({ transportId: '801' }, { $set: { retryEventAt: new Date(0) } });
      await bridge.recoverPublication();
      await bridge.recoverPublication();
      const record = await DotReceipt.findOne({ transportId: '801' }).lean();
      expect(record?.state).toBe('accepted');
      expect(events).toEqual([record!.id]);
    });
    it('restarts the actual BullMQ scheduler and drains a persisted voice-only request once', async () => {
      await Dispatch.deleteMany({});
      const io = media(),
        service = new Notifications({ ...env, KOKORO_MODEL_DIR: '/fixture' }, io);
      const bridge = new EventBridge(env, vi.fn());
      const prefix = 'notice-test-' + randomUUID();
      const workerRedis = redis.duplicate({ maxRetriesPerRequest: null });
      const queue = new Queue('callbot-notifications', { connection: redis, prefix });
      let close = await startNotificationWorker(prefix, redis, workerRedis, service, bridge);
      try {
        await close();
        await service.enqueue({ ...payload('worker-restart'), deliveryMode: 'voice' });
        close = await startNotificationWorker(prefix, redis, workerRedis, service, bridge);
        await vi.waitFor(
          async () =>
            expect(await service.status('worker-restart')).toMatchObject({
              voice: { state: 'delivered', telegramMessageId: 72 },
            }),
          { timeout: 8000 },
        );
        expect(io.text).not.toHaveBeenCalled();
        expect(io.voice).toHaveBeenCalledOnce();
      } finally {
        await close();
        await queue.obliterate({ force: true });
        await queue.close();
        await workerRedis.quit();
      }
    });
    it('sends Opus through the shared multipart transport and holds an upload whose response is lost', async () => {
      await Dispatch.deleteMany({});
      const received: Buffer[] = [];
      const endpoint = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        received.push(Buffer.concat(chunks));
        if (received.length === 1) {
          req.socket.destroy();
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, result: { message_id: 1234 } }));
      });
      endpoint.listen(0, '127.0.0.1');
      await once(endpoint, 'listening');
      try {
        const address = endpoint.address();
        if (!address || typeof address === 'string') throw Error('fixture port unavailable');
        const transport = telegramVoice(
          env,
          new Telegram('fixture', { apiRoot: 'http://127.0.0.1:' + address.port }),
        );
        const svc = new Notifications(
          { ...env, KOKORO_MODEL_DIR: '/fixture' },
          { ...media(), voice: async (buf) => (await transport.audio(13, buf)).message_id },
        );
        const submit = (id: string) => svc.enqueue({ ...payload(id), deliveryMode: 'voice' });
        await submit('lost-voice');
        await svc.tick();
        await submit('lost-voice');
        await svc.tick();
        expect(await svc.status('lost-voice')).toMatchObject({
          voice: {
            state: 'delivery_unknown',
            failureStage: 'telegram_upload',
            failureCode: 'ECONNRESET',
          },
        });
        expect(received).toHaveLength(1);
        expect(received[0]!.includes(opus)).toBe(true);
        expect(received[0]!.includes(Buffer.from('filename="chief.ogg"'))).toBe(true);
        await submit('fresh-voice');
        await svc.tick();
        expect(await svc.status('fresh-voice')).toMatchObject({
          voice: { state: 'delivered', telegramMessageId: 1234 },
        });
      } finally {
        endpoint.close();
        await once(endpoint, 'close');
      }
    });
    it('keeps pre-upload accounting and encoding failures retryable without an ambiguous send', async () => {
      await Dispatch.deleteMany({});
      const io = media(),
        svc = new Notifications({ ...env, KOKORO_MODEL_DIR: '/fixture' }, io);
      await svc.enqueue({ ...payload('before-upload'), deliveryMode: 'voice' });
      vi.spyOn(Dispatch, 'create').mockRejectedValueOnce(new Error('database unavailable'));
      try {
        await expect(svc.tick()).rejects.toThrow('database unavailable');
      } finally {
        vi.restoreAllMocks();
      }
      expect(await svc.status('before-upload')).toMatchObject({ voice: { state: 'pending' } });
      io.synthesize.mockResolvedValueOnce(Buffer.from('invalid'));
      await svc.tick();
      expect(await svc.status('before-upload')).toMatchObject({
        voice: { state: 'pending', failureCode: 'INVALID_OPUS' },
      });
      expect(io.voice).not.toHaveBeenCalled();
      await Notice.updateOne({ id: 'before-upload' }, { $unset: { 'voice.next': 1 } });
      await svc.tick();
      expect(io.voice).toHaveBeenCalledOnce();
    });
    it('retries a confirmed Telegram receipt write without submitting the audio twice', async () => {
      await Dispatch.deleteMany({});
      const io = media(),
        svc = new Notifications({ ...env, KOKORO_MODEL_DIR: '/fixture' }, io);
      await svc.enqueue({ ...payload('receipt-write'), deliveryMode: 'voice' });
      io.voice.mockImplementationOnce(async () => {
        vi.spyOn(Notice, 'updateMany').mockRejectedValueOnce(
          new Error('database connection dropped'),
        );
        return 81;
      });
      try {
        await svc.tick();
        await svc.tick();
      } finally {
        vi.restoreAllMocks();
      }
      expect(await svc.status('receipt-write')).toMatchObject({
        voice: { state: 'delivered', telegramMessageId: 81 },
      });
      expect(io.voice).toHaveBeenCalledOnce();
    });
    it('binds native Telegram text and transcribed replies after worker restart to distinct delivered decisions', async () => {
      const prefix = 'decision-' + randomUUID(),
        cfg = {
          ...env,
          QUEUE_PREFIX: prefix,
          ENABLE_VOICE_INPUT: true,
          ENABLE_VOICE_REPLIES: false,
        };
      const jobsRedis = redis.duplicate({ maxRetriesPerRequest: null });
      const sessions = new SessionService(cfg, redis);
      const owner = cfg.TELEGRAM_OWNER_ID,
        chat = { id: owner, type: 'private' };
      const actor = { userId: owner, chatId: owner, chatType: 'private' };
      const notices = new Notifications(cfg, media());
      const seed = async (id: string, msg: number, channel: 'text' | 'voice') => {
        return Notice.create({
          owner,
          id,
          source: 'general',
          decision: true,
          eventKey: 'general|action-' + id,
          expires: new Date(Date.now() + 3600000),
          due: new Date(),
          purge: new Date(Date.now() + 86400000),
          text: { state: 'unused' },
          voice: { state: 'unused' },
          [channel]: { state: 'delivered', telegramId: msg },
        });
      };
      const a = await seed('decision-a', 901, 'text'),
        b = await seed('decision-b', 902, 'voice');
      const sent: object[] = [];
      const bridge = new EventBridge(cfg, vi.fn(), async (_url, _headers, body) => {
        const event = JSON.parse(body);
        if (event.type === 'verification')
          return { status: 200, body: JSON.stringify({ challenge: event.challenge }) };
        sent.push(event.data);
        await bridge.reply(event.data.requestId, 'Received synthetic response.');
        return { status: 202, body: '' };
      });
      await DotSubscription.deleteMany({ owner });
      await bridge.subscribe(
        'https://callback.example/decisions',
        'whsec_' + Buffer.alloc(32, 8).toString('base64'),
        60000,
        Math.floor(Date.now() / 1000) + 120,
      );
      const responder = dotResponder(cfg, sessions, bridge);
      const speech = {
        transcribe: vi.fn(async () => ({
          text: 'Chief, approve the synthetic test please.',
          provider: 'fixture',
          language: 'en' as const,
          milliseconds: 1,
        })),
        synthesize: vi.fn(),
      };
      const transport = {
        receive: vi.fn(async () => opus),
        activity: vi.fn(async () => true),
        text: vi.fn(async () => true),
        audio: vi.fn(async () => true),
      };
      const worker = () =>
        new VoiceConversation(cfg, speech, responder, sessions, transport, jobsRedis);
      let service = worker();
      const bot = createBot(cfg, {
        turn: (actor, input) => service.accept(actor, input),
        brief: vi.fn(),
        status: vi.fn(),
        session: vi.fn(),
        chat: vi.fn(),
      });
      bot.botInfo = {
        id: 88,
        is_bot: true,
        first_name: 'Chief',
        username: 'fixture',
        can_join_groups: false,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
      };
      const update = (id: number, reply: number, body: object) =>
        ({
          update_id: id,
          message: {
            date: 1,
            message_id: id,
            chat,
            from: { id: owner, is_bot: false, first_name: 'Owner' },
            reply_to_message: { message_id: reply, date: 1, chat, from: bot.botInfo },
            ...body,
          },
        }) as Update;
      const queue = new Queue('callbot-voice', { connection: redis, prefix });
      try {
        expect(
          await responder.respond('Chief approve the synthetic test please.', actor, '930'),
        ).toContain('Which notification');
        expect(await responder.respond('approve', actor, '931', undefined, true, 999)).toContain(
          'Which notification',
        );
        expect(
          await responder.respond(
            'Decision decision-b approve',
            actor,
            '932',
            undefined,
            false,
            901,
          ),
        ).toContain('do not match');
        expect(sent).toHaveLength(0);
        await bot.handleUpdate(update(940, 901, { text: 'approve' }));
        await bot.handleUpdate(
          update(941, 902, { voice: { file_id: 'fixture', file_unique_id: 'v', duration: 1 } }),
        );
        expect(await VoiceJob.findOne({ ownerId: owner, messageId: 941 }).lean()).toMatchObject({
          replyTo: 902,
        });
        await service.close();
        service = worker();
        await service.start(jobsRedis);
        await vi.waitFor(
          async () =>
            expect(
              await VoiceJob.find({ ownerId: owner, messageId: { $in: [940, 941] } })
                .sort({ messageId: 1 })
                .select('state fault attempts')
                .lean(),
            ).toMatchObject([{ state: 'completed' }, { state: 'completed' }]),
          { timeout: 8000 },
        );
        expect(speech.transcribe).toHaveBeenCalledOnce();
        expect(sent).toMatchObject([
          {
            text: 'approve',
            decision: {
              decisionId: a._id.toString(),
              notificationId: a.id,
              telegramMessageId: 901,
              relatedEventId: 'action-decision-a',
            },
          },
          {
            text: 'Chief, approve the synthetic test please.',
            decision: {
              decisionId: b._id.toString(),
              notificationId: b.id,
              telegramMessageId: 902,
              relatedEventId: 'action-decision-b',
            },
          },
        ]);
        expect(await responder.respond('approve', actor, '942', undefined, true, 902)).toContain(
          'unavailable',
        );
        const expired = await seed('too-late', 903, 'voice');
        await Notice.updateOne({ _id: expired._id }, { $set: { expires: new Date(0) } });
        expect(await responder.respond('approve', actor, '943', undefined, true, 903)).toContain(
          'unavailable',
        );
        await seed('revoked', 904, 'voice');
        await notices.cancel('revoked');
        expect(await responder.respond('approve', actor, '944', undefined, true, 904)).toContain(
          'unavailable',
        );
        expect(sent).toHaveLength(2);
      } finally {
        await service.close();
        await queue.obliterate({ force: true });
        await queue.close();
        await jobsRedis.quit();
      }
    });
  },
);
