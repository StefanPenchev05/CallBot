import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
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
import { DotReceipt, DotSubscription } from '../src/dot/models.js';
import { Conversation } from '../src/models/Conversation.model.js';
import { Preference } from '../src/models/Preference.model.js';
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
  const bridge = new EventBridge({...env, DOT_CALLBACK_ORIGIN: undefined, DOT_MCP_TLS_DIR: dir}, vi.fn(), post);
  const secret = 'whsec_' + Buffer.alloc(32, 3).toString('base64');
  const expires = Math.floor(Date.now()/1000) + 60;
  try {
    await expect(bridge.subscribe('https://user@callback.example/hidden', secret, 1000, expires)).rejects.toThrow('DOT_DESTINATION_BLOCKED');
    await expect(bridge.subscribe('https://callback.example/hidden?key=private', secret, 1000, expires)).rejects.toThrow('DOT_CALLBACK_PIN_REQUIRED');
    const file = join(dir,'callback-origin.candidate');
    expect(await readFile(file,'utf8')).toBe('https://callback.example\n');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(post).not.toHaveBeenCalled();
  } finally { await rm(dir,{recursive:true}); }
});
describe.skipIf(process.env.RUN_INTEGRATION_TESTS !== 'true')(
  'authenticated CallBot MCP feasibility',
  () => {
    const db = 'dot_' + randomUUID().replaceAll('-', '') + '_test';
    let redis: Redis;
    beforeAll(async () => {
      await mongoose.connect(process.env.TEST_MONGODB_URI ?? 'mongodb://localhost:27018/test', {
        dbName: db,
      });
      await Promise.all([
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
      const app = createApp({
        ready: async () => true,
        dotRouter: dotMcp(env, bridge, async () => keys.publicKey),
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
      ).toEqual(['send_test_notification', 'return_turn_response', 'delivery_status']);
      expect((await rpc('events/list')).body.result.events[0].name).toBe(eventName);
      const invoke = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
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
      await rpc('events/unsubscribe', destination);
      expect(await DotSubscription.countDocuments()).toBe(0);
    });
  },
);
