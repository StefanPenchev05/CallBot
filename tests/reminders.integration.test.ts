import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { Redis } from 'ioredis';
import request from 'supertest';
import express from 'express';
import { generateKeyPair, SignJWT } from 'jose';
import { parseEnv } from '../src/config/env.js';
import { dotIngress, dotMcp } from '../src/dot/mcp.js';
import { EventBridge } from '../src/dot/bridge.js';
import { Reminders, deadline } from '../src/reminders/service.js';
import { snapshot, type Reminder } from '../src/reminders/schema.js';
import { remindersRouter } from '../src/reminders/http.js';

const row: Reminder = { title: 'Review', completed: false, due: { kind: 'none' } };
it('evaluates dates in the deadline zone through midnight and DST, and excludes undated or completed items', () => {
  const now = new Date('2026-03-29T22:30:00Z'),
    end = new Date(+now + 86400000);
  const check = (due: Reminder['due'], completed = false) =>
    deadline({ ...row, due, completed }, now, end);
  expect(check({ kind: 'date', date: '2026-03-29', zone: 'Europe/Luxembourg' })).toBe('overdue');
  expect(check({ kind: 'date', date: '2026-03-29', zone: 'America/New_York' })).toBe('upcoming');
  expect(check({ kind: 'time', at: now.toISOString(), zone: 'UTC' })).toBe('upcoming');
  expect(check({ kind: 'none' })).toBe('other');
  expect(check({ kind: 'unknown' })).toBe('other');
  expect(check({ kind: 'time', at: '2025-01-01T00:00:00Z', zone: 'UTC' }, true)).toBe('other');
});
it('rejects invalid date, zone, boolean, unknown fields and incomplete manifests', () => {
  for (const item of [
    { ...row, due: { kind: 'date', date: '2026-02-30', zone: 'UTC' } },
    { ...row, due: { kind: 'date', date: '2026-01-01', zone: 'bogus' } },
    { ...row, completed: 'false' },
    { ...row, owner: 3 },
  ]) {
    expect(
      snapshot.safeParse({
        snapshotAt: new Date().toISOString(),
        complete: true,
        lists: [{ id: 'one', items: [item] }],
      }).success,
    ).toBe(false);
  }
});
describe.skipIf(process.env.RUN_INTEGRATION_TESTS !== 'true')(
  'reminder ingestion and queries',
  () => {
    const db = 'reminders_' + randomUUID().replaceAll('-', '') + '_test';
    const token = randomBytes(32).toString('base64url');
    const device = {
      id: 'iphone',
      ownerId: 17,
      tokenSha256: createHash('sha256').update(token).digest('hex'),
      lists: [{ id: 'one', name: 'One' }],
    };
    let dir: string, file: string, svc: Reminders, redis: Redis;
    const app = express();
    const post = (body: unknown, secret = token) =>
      request(app)
        .post('/iphone/snapshots')
        .set('Authorization', 'Bearer ' + secret)
        .send(body as object);
    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), 'reminders-test-'));
      file = join(dir, 'devices.json');
      await writeFile(file, JSON.stringify({ devices: [device] }));
      await mongoose.connect(process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27018/test', {
        dbName: db,
      });
      redis = new Redis(process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6380');
      svc = new Reminders(file, 17, 1, 1);
      await svc.init();
      app.use(remindersRouter(svc, redis, db));
    });
    it('publishes six read-only tools behind owner OAuth and keeps ingestion outside MCP', async () => {
      const env = parseEnv({
        MONGODB_URI: 'mongodb://localhost/test',
        REDIS_URL: 'redis://localhost',
        TELEGRAM_OWNER_ID: '17',
        TELEGRAM_BOT_TOKEN: 'test',
        ENABLE_DOT_MCP: 'true',
        DOT_MCP_LOCAL_PORT: '3036',
        DOT_MCP_RESOURCE: 'https://test.example/mcp',
        DOT_OAUTH_ISSUER: 'https://issuer.example',
        DOT_OAUTH_JWKS_URL: 'https://issuer.example/keys',
        DOT_OAUTH_SUBJECT: 'owner',
        ENCRYPTION_KEY: 'a'.repeat(64),
      });
      const keys = await generateKeyPair('RS256');
      const api = dotIngress(
        dotMcp(
          env,
          new EventBridge(env, async () => ({ message_id: 1 })),
          async () => keys.publicKey,
          undefined,
          svc,
        ),
      );
      const bearer = await new SignJWT({ scope: 'callbot:bridge' })
        .setProtectedHeader({ alg: 'RS256' })
        .setSubject('owner')
        .setIssuer(env.DOT_OAUTH_ISSUER!)
        .setAudience(env.DOT_MCP_RESOURCE!)
        .setExpirationTime('5m')
        .sign(keys.privateKey);
      const rpc = (method: string, params: unknown, token: string) =>
        request(api)
          .post('/mcp')
          .set('Authorization', 'Bearer ' + token)
          .send({ jsonrpc: '2.0', id: 1, method, params });
      expect((await rpc('tools/list', {}, token)).status).toBe(401);
      const catalog = (await rpc('tools/list', {}, bearer)).body.result.tools;
      const names = [
        'list_reminder_lists',
        'list_reminders',
        'search_reminders',
        'get_overdue_reminders',
        'get_upcoming_reminders',
        'get_reminders_sync_status',
      ];
      for (const name of names) {
        expect(catalog).toContainEqual(
          expect.objectContaining({
            name,
            annotations: expect.objectContaining({ readOnlyHint: true }),
          }),
        );
        const result = (
          await rpc(
            'tools/call',
            { name, arguments: name === 'search_reminders' ? { query: 'test' } : {} },
            bearer,
          )
        ).body.result;
        expect(JSON.parse(result.content[0].text)).toMatchObject({ freshness: 'unavailable' });
      }
      expect((await request(api).post('/ingest/reminders/iphone/snapshots')).status).toBe(404);
    });
    it('enforces JSON byte and device rate limits before accepting a snapshot', async () => {
      const bounded = express().use(remindersRouter(svc, redis, db + '_limits'));
      const upload = (body: object) =>
        request(bounded)
          .post('/iphone/snapshots')
          .set('Authorization', 'Bearer ' + token)
          .send(body);
      expect((await upload({ title: 'x'.repeat(262145) })).status).toBe(413);
      for (let i = 0; i < 11; i++) expect((await upload({})).status).toBe(400);
      expect((await upload({})).status).toBe(429);
    });
    afterAll(async () => {
      await redis?.quit();
      if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
      if (dir) await rm(dir, { recursive: true });
    });
    it('authenticates, replaces atomically, rejects partial and replayed uploads and preserves distinct occurrences', async () => {
      const now = Date.now() - 10000;
      const items = [
        { ...row, externalId: 'stable', occurrenceId: 'a', recurring: true },
        {
          ...row,
          externalId: 'stable',
          occurrenceId: 'b',
          completed: true,
          completedAt: new Date(now).toISOString(),
        },
        row,
        row,
      ];
      const payload = {
        snapshotAt: new Date(now).toISOString(),
        complete: true,
        lists: [{ id: 'one', items }],
      };
      expect((await post(payload, 'wrong')).status).toBe(401);
      const responses = await Promise.all([post(payload), post(payload)]);
      expect(responses.map((r) => r.status)).toEqual([200, 200]);
      expect(responses.filter((r) => r.body.duplicate)).toHaveLength(1);
      expect((await post({ ...payload, complete: false })).status).toBe(400);
      expect((await post({ ...payload, lists: [{ id: 'other', items: [] }] })).status).toBe(403);
      expect(
        (await post({ ...payload, lists: [{ id: 'one', items: [{ ...row, notes: 'private' }] }] }))
          .status,
      ).toBe(400);
      expect((await post({ ...payload, snapshotAt: new Date(now - 1).toISOString() })).status).toBe(
        409,
      );
      expect(
        (await post({ ...payload, snapshotAt: new Date(now - 600000).toISOString() })).status,
      ).toBe(409);
      expect((await post({ ...payload, lists: [{ id: 'one', items: [] }] })).status).toBe(409);
      const search = await svc.query('search_reminders', { query: 'REVIEW' });
      expect(search).toMatchObject({
        total: 4,
        freshness: 'fresh',
        items: [
          { externalId: 'stable', occurrenceId: 'a' },
          { externalId: 'stable', occurrenceId: 'b' },
          { row: 2 },
          { row: 3 },
        ],
      });
      expect(await svc.query('list_reminders', { completed: true })).toMatchObject({ total: 1 });
      expect(await svc.query('get_reminders_sync_status', {}, new Date(now + 61000))).toMatchObject(
        { freshness: 'stale' },
      );
      expect(await svc.query('list_reminders', {}, new Date(now + 90000000))).toMatchObject({
        freshness: 'unavailable',
        total: 0,
      });
      expect(await new Reminders(file, 18, 1, 1).query('list_reminders', {})).toMatchObject({
        sources: [],
        total: 0,
      });
      expect(
        (
          await post({
            ...payload,
            snapshotAt: new Date(now + 1).toISOString(),
            lists: [{ id: 'one', items: [items[0]] }],
          })
        ).status,
      ).toBe(200);
      expect(await svc.query('list_reminders', {})).toMatchObject({
        total: 1,
        items: [{ externalId: 'stable' }],
      });
      await writeFile(file, JSON.stringify({ devices: [] }));
      expect((await post(payload)).status).toBe(401);
      expect(await svc.query('list_reminders', {})).toMatchObject({ total: 0 });
    });
  },
);
