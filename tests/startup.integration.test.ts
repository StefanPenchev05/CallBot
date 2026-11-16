import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import mongoose, { type Connection } from 'mongoose';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { createQueues, type Queues } from '../src/scheduling/queues.js';
import { probeMongoDB, probeRedis } from '../src/diagnostics/smoke.js';

const enabled = process.env.RUN_INTEGRATION_TESTS === 'true';
const baseUri = process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27018/callbot_test';
const redisUrl = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6380';
async function eventually(check: () => Promise<boolean>, timeout = 10_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error('Timed out waiting for the expected application state');
}
async function freePort() {
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
const message = (id: number, text: string, owner = 123, group = false) => ({
  update_id: id,
  message: {
    message_id: id,
    date: 1,
    from: { id: owner, is_bot: false, first_name: 'Owner' },
    chat: group
      ? { id: -1, type: 'group', title: 'Test group' }
      : { id: owner, type: 'private', first_name: 'Owner' },
    text,
    entities: [{ type: 'bot_command', offset: 0, length: text.length }],
  },
});

describe.skipIf(!enabled)('actual application startup with mocked provider transports', () => {
  let connection: Connection;
  let redis: Redis;
  let queues: Queues;
  let child: ChildProcess | undefined;
  let fixture: http.Server;
  let transport: string;
  let port: number;
  let prefix: string;
  let database: string;
  let uri: string;
  let failPolling: boolean;
  let updates: ReturnType<typeof message>[];
  let sent: { chat_id: number; text: string }[];
  let openaiCalls: number;
  let output: string;
  let exited: Promise<number | null> | undefined;
  beforeAll(async () => {
    if (!baseUri.split('?')[0]?.endsWith('_test'))
      throw new Error('Test database must end in _test');
    redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
    await redis.ping();
    fixture = http.createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString() || '{}');
        res.setHeader('content-type', 'application/json');
        if (req.url === '/telegram/getMe')
          res.end(
            JSON.stringify({
              id: 999,
              is_bot: true,
              first_name: 'CallBot',
              username: 'callbot_fixture',
            }),
          );
        else if (req.url === '/telegram/deleteWebhook') {
          res.statusCode = failPolling ? 401 : 200;
          res.end('true');
        } else if (req.url === '/telegram/getUpdates') {
          const { offset } = z.object({ offset: z.number().default(0) }).parse(body);
          const pending = updates.filter((update) => update.update_id >= offset);
          await new Promise((resolve) => setTimeout(resolve, 40));
          res.end(JSON.stringify(pending));
        } else if (req.url === '/telegram/sendMessage') {
          const data = z.object({ chat_id: z.number(), text: z.string() }).parse(body);
          sent.push(data);
          res.end(
            JSON.stringify({
              message_id: sent.length,
              chat: { id: 123, type: 'private' },
              text: data.text,
            }),
          );
        } else if (req.url === '/openai/responses') {
          openaiCalls++;
          const payload = z
            .object({
              model: z.literal('fixture-model'),
              input: z.string(),
              store: z.literal(false),
              text: z.object({
                format: z
                  .object({ type: z.literal('json_schema'), strict: z.literal(true) })
                  .passthrough(),
              }),
            })
            .parse(body);
          const input = z
            .object({ events: z.array(z.object({ id: z.string() })) })
            .parse(JSON.parse(payload.input));
          const report = {
            headline: 'Synthetic briefing delivered',
            summary: 'One synthetic demo event.',
            priority: 'low',
            sections: [
              {
                source: 'github',
                title: 'Demo',
                content: 'Synthetic setup event only.',
                eventIds: input.events.map((e) => e.id),
              },
            ],
            actionItems: [],
            spokenBriefing: 'Synthetic demo event.',
          };
          res.end(
            JSON.stringify({
              id: 'resp_fixture',
              object: 'response',
              status: 'completed',
              output: [
                {
                  type: 'message',
                  id: 'msg_fixture',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: JSON.stringify(report), annotations: [] }],
                },
              ],
            }),
          );
        } else {
          res.statusCode = 500;
          res.end('{}');
        }
      } catch {
        res.statusCode = 500;
        res.end('{}');
      }
    });
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    transport = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
  });
  beforeEach(async () => {
    const id = randomUUID().replaceAll('-', '');
    database = `callbot_startup_${id}_test`;
    const url = new URL(baseUri.replace(/^mongodb:/, 'http:'));
    url.pathname = `/${database}`;
    uri = url.toString().replace(/^http:/, 'mongodb:');
    connection = await mongoose
      .createConnection(uri, { serverSelectionTimeoutMS: 5000 })
      .asPromise();
    prefix = `callbot-test-${id}`;
    queues = createQueues(redis, prefix);
    port = await freePort();
    failPolling = false;
    updates = [];
    sent = [];
    openaiCalls = 0;
    output = '';
    child = undefined;
    exited = undefined;
  });
  const start = () => {
    // Explicit environment excludes inherited credentials and optional integrations.
    child = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', './tests/fixtures/provider-preload.ts', './src/server.ts'],
      {
        cwd: process.cwd(),
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          NODE_ENV: 'test',
          PORT: String(port),
          MONGODB_URI: uri,
          REDIS_URL: redisUrl,
          QUEUE_PREFIX: prefix,
          TELEGRAM_BOT_TOKEN: '999:fixture-token',
          TELEGRAM_OWNER_ID: '123',
          TELEGRAM_MODE: 'polling',
          OPENAI_API_KEY: 'fixture-key',
          OPENAI_MODEL: 'fixture-model',
          OPENAI_BASE_URL: 'https://api.openai.com/v1',
          ENABLE_GMAIL: 'false',
          ENABLE_GITHUB: 'false',
          ENABLE_VOICE_BRIEFINGS: 'false',
          ENABLE_MOCK_EVENTS: 'true',
          CALLBOT_TEST_TRANSPORT: transport,
          DOTENV_CONFIG_PATH: '/dev/null',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    exited = new Promise((resolve, reject) => {
      child!.once('exit', resolve);
      child!.once('error', reject);
    });
  };
  afterEach(async () => {
    if (child && child.exitCode === null) child.kill('SIGTERM');
    if (exited)
      await Promise.race([
        exited,
        new Promise((_, reject) =>
          setTimeout(() => {
            child?.kill('SIGKILL');
            reject(new Error('Application failed to shut down'));
          }, 8000).unref(),
        ),
      ]);
    for (const queue of Object.values(queues)) {
      await queue.obliterate({ force: true });
      await queue.close();
    }
    // This database is unique to this test run; no existing database is dropped.
    await connection.dropDatabase();
    await connection.close();
  });
  afterAll(async () => {
    await redis.quit();
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
  });
  it('starts with only mandatory credentials and completes /start → /brief → persisted Telegram delivery', async () => {
    start();
    await eventually(async () => {
      try {
        return (await fetch(`http://127.0.0.1:${port}/health/ready`)).status === 200;
      } catch {
        return false;
      }
    });
    updates.push(message(1, '/start', 456), message(2, '/brief', 123, true), message(3, '/brief'));
    await eventually(async () => sent.some((m) => m.text === 'Please send /start first.'));
    expect(await connection.collection('preferences').countDocuments()).toBe(0);
    expect(openaiCalls).toBe(0);
    updates.push(message(4, '/start'));
    await eventually(async () =>
      Boolean(await connection.collection('preferences').findOne({ ownerId: 123 })),
    );
    updates.push(message(5, '/brief'));
    await eventually(async () =>
      Boolean(
        await connection
          .collection('briefings')
          .findOne({ deliveryStatus: 'delivered', completedAt: { $exists: true } }),
      ),
    );
    expect(openaiCalls).toBe(1);
    expect(sent.every((m) => m.chat_id === 123)).toBe(true);
    expect(sent.some((m) => m.text.includes('Synthetic briefing delivered'))).toBe(true);
    expect(sent.some((m) => m.text.includes('gmail: current status unknown (disabled)'))).toBe(
      true,
    );
    expect(
      await connection.collection('events').countDocuments({ reportedAt: { $exists: true } }),
    ).toBe(1);
    expect(
      await connection
        .collection('deliveries')
        .countDocuments({ status: 'delivered', providerMessageId: { $exists: true } }),
    ).toBeGreaterThan(0);
    expect(await connection.collection('integrations').countDocuments()).toBe(0);
    expect(output).not.toMatch(/fixture-token|fixture-key/);
  }, 20_000);
  it('exits nonzero if Telegram polling cannot start', async () => {
    failPolling = true;
    start();
    const code = await Promise.race([
      exited!,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error('Application did not stop after polling failure')),
          8000,
        ).unref(),
      ),
    ]);
    expect(code).toBe(1);
    expect(openaiCalls).toBe(0);
  }, 15_000);
  it('checks real database write/index and Redis Lua capabilities without changing application data', async () => {
    await connection.collection('sentinel').insertOne({ keep: true });
    await probeMongoDB({ MONGODB_URI: uri });
    await probeRedis({ REDIS_URL: redisUrl });
    expect(await connection.collection('sentinel').countDocuments({ keep: true })).toBe(1);
    expect(
      (await connection.db!.listCollections().toArray()).some((c) =>
        c.name.startsWith('__callbot_smoke_'),
      ),
    ).toBe(false);
  });
});
