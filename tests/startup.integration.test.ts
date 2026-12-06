import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import mongoose, { type Connection } from 'mongoose';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { createQueues, type Queues } from '../src/scheduling/queues.js';
import { BRIEFING_SCHEDULER_ID } from '../src/scheduling/schedule.service.js';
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
    ...(text.startsWith('/')
      ? { entities: [{ type: 'bot_command', offset: 0, length: text.length }] }
      : {}),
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
  let childEnv: NodeJS.ProcessEnv;
  let voiceCalls: number;
  let chatCalls: number;
  let failDelivery: boolean;
  let briefingInputs: { id: string; source: string }[][];
  let githubSyncs: number;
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
        if (req.url === '/health-target') {
          res.statusCode = 503;
          res.end('{}');
        } else if (req.url?.startsWith('/github/')) {
          expect(req.method).toBe('GET');
          const path = new URL(req.url, transport).pathname;
          const date = '2026-11-17T12:00:00Z';
          const issue = {
            id: 1,
            number: 1,
            title: 'Fixture issue',
            state: 'open',
            updated_at: date,
            created_at: date,
          };
          let result: unknown = [];
          if (path.endsWith('/issues')) {
            githubSyncs++;
            result = [issue, { ...issue, id: 2, number: 2, pull_request: {} }];
          } else if (path.endsWith('/actions/runs'))
            result = {
              workflow_runs: [
                {
                  id: 3,
                  name: 'Build',
                  status: 'completed',
                  conclusion: 'failure',
                  updated_at: date,
                },
              ],
            };
          else if (path.endsWith('/deployments'))
            result = [{ id: 4, environment: 'local', created_at: date }];
          else if (path.endsWith('/statuses'))
            result = [{ id: 5, state: 'success', created_at: date }];
          res.end(JSON.stringify(result));
        } else if (req.url === '/openai/audio/speech') {
          expect(body).toMatchObject({
            model: 'fixture-speech',
            voice: 'fixture-voice',
            response_format: 'mp3',
          });
          res.setHeader('content-type', 'audio/mpeg');
          res.end(Buffer.from([0x49, 0x44, 0x33, 0, 0]));
        } else if (req.url === '/telegram/sendVoice') {
          const audio = z
            .object({
              chat_id: z.literal(123),
              voice: z.object({
                source: z.object({ type: z.literal('Buffer'), data: z.array(z.number()) }),
                filename: z.literal('briefing.mp3'),
              }),
            })
            .parse(body);
          expect(audio.voice.source.data.slice(0, 3)).toEqual([0x49, 0x44, 0x33]);
          voiceCalls++;
          res.end(JSON.stringify({ message_id: 1000 + voiceCalls }));
        } else if (req.url === '/telegram/getMe')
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
          if (failDelivery && data.text.includes('Synthetic briefing delivered')) {
            res.statusCode = 503;
            res.end('{}');
            return;
          }
          sent.push(data);
          res.end(
            JSON.stringify({
              message_id: sent.length,
              chat: { id: 123, type: 'private' },
              text: data.text,
            }),
          );
        } else if (req.url === '/openai/responses') {
          if (z.object({ input: z.array(z.unknown()) }).safeParse(body).success) {
            chatCalls++;
            const input = (body as { input: { type?: string; output?: string }[] }).input;
            const toolOutput = input.find((item) => item.type === 'function_call_output');
            if (toolOutput) expect(toolOutput.output).toContain('monitoring');
            res.end(
              JSON.stringify({
                id: 'resp_chat',
                object: 'response',
                status: 'completed',
                output: toolOutput
                  ? [
                      {
                        type: 'message',
                        id: 'msg_chat',
                        role: 'assistant',
                        status: 'completed',
                        content: [
                          {
                            type: 'output_text',
                            text: 'Read-only tool checked application status.',
                            annotations: [],
                          },
                        ],
                      },
                    ]
                  : [
                      {
                        type: 'function_call',
                        id: 'fc_1',
                        call_id: 'call_1',
                        name: 'get_application_status',
                        arguments: '{"applicationId":null}',
                        status: 'completed',
                      },
                    ],
              }),
            );
            return;
          }
          openaiCalls++;
          const payload = z
            .object({
              model: z.literal('gpt-4.1-mini'),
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
            .object({ events: z.array(z.object({ id: z.string(), source: z.string() })) })
            .parse(JSON.parse(payload.input));
          briefingInputs.push(input.events);
          const report = {
            headline: 'Synthetic briefing delivered',
            summary: 'One synthetic demo event.',
            priority: 'low',
            sections: input.events.map((e) => ({
              source: e.source,
              title: 'Fixture',
              content: 'Synthetic fixture event.',
              eventIds: [e.id],
            })),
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
    voiceCalls = 0;
    chatCalls = 0;
    failDelivery = false;
    briefingInputs = [];
    githubSyncs = 0;
    child = undefined;
    exited = undefined;
  });
  const start = (overrides: NodeJS.ProcessEnv = {}) => {
    // Explicit environment excludes inherited credentials and optional integrations.
    child = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', './tests/fixtures/provider-preload.ts', './src/server.ts'],
      {
        cwd: process.cwd(),
        env: (childEnv = {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          NODE_ENV: 'test',
          PORT: String(port),
          MONGODB_URI: uri,
          REDIS_URL: redisUrl,
          QUEUE_PREFIX: prefix,
          ASSISTANT_MODE: 'explicit-fallback',
  TELEGRAM_BOT_TOKEN: '999:fixture-token',
          TELEGRAM_OWNER_ID: '123',
          TELEGRAM_MODE: 'polling',
          OPENAI_API_KEY: 'fixture-key',
          OPENAI_MODEL: 'gpt-4.1-mini',
          OPENAI_BASE_URL: 'https://api.openai.com/v1',
          ENABLE_GMAIL: 'false',
          ENABLE_GITHUB: 'false',
          ENABLE_VOICE_BRIEFINGS: 'false',
          ENABLE_MOCK_EVENTS: 'true',
          CALLBOT_TEST_TRANSPORT: transport,
          DOTENV_CONFIG_PATH: '/dev/null',
          ...overrides,
        }),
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
    if (exited) {
      const currentChild = child;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          exited,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              currentChild?.kill('SIGKILL');
              reject(new Error('Application failed to shut down'));
            }, 8000).unref();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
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
  it('executes the real eight-hour scheduled job with sync, retry, voice and restart continuity', async () => {
    const overrides = {
      ENABLE_GITHUB: 'true',
      GITHUB_TOKEN: 'fixture-github',
      GITHUB_REPOSITORIES: 'owner/repo',
      ENABLE_MOCK_EVENTS: 'false',
      ENABLE_VOICE_BRIEFINGS: 'true',
      OPENAI_TTS_MODEL: 'fixture-speech',
      OPENAI_TTS_VOICE: 'fixture-voice',
      MONITORED_APPLICATIONS: JSON.stringify([
        {
          id: 'local',
          name: 'Local fixture',
          url: `${transport}/health-target`,
          allowPrivateNetwork: true,
        },
      ]),
    };
    const ready = () =>
      eventually(async () => {
        try {
          return (await fetch(`http://127.0.0.1:${port}/health/ready`)).status === 200;
        } catch {
          return false;
        }
      });
    const runScheduled = async () => {
      const command = spawn(
        process.execPath,
        ['--import', 'tsx', 'src/diagnostics/schedule.ts', '--run-now'],
        { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let result = '';
      command.stdout.on('data', (chunk: Buffer) => {
        result += chunk.toString();
      });
      command.stderr.on('data', (chunk: Buffer) => {
        result += chunk.toString();
      });
      const [code] = await once(command, 'exit');
      expect(code).toBe(0);
      expect(result).toContain('repeat interval is unchanged');
      expect(result).not.toMatch(/fixture-token|fixture-key|fixture-github/);
    };
    start(overrides);
    await ready();
    await eventually(async () => (await connection.collection('events').countDocuments()) === 6);
    updates.push(message(10, '/start'));
    await eventually(async () => sent.some((m) => m.text.includes('/help')));
    updates.push(
      message(11, '/help'),
      message(12, '/status'),
      message(13, 'How are my apps?', 456),
      message(14, 'How are my apps?'),
    );
    await eventually(async () => sent.some((m) => m.text.includes('Read-only tool checked')));
    expect(chatCalls).toBe(2);
    expect(sent.some((m) => m.text.includes('Next scheduled briefing:'))).toBe(true);
    expect(sent.every((m) => m.chat_id === 123)).toBe(true);
    expect(await queues.briefing.getJobSchedulersCount()).toBe(1);
    const scheduler = await queues.briefing.getJobScheduler(BRIEFING_SCHEDULER_ID);
    expect(scheduler?.every).toBe(8 * 3600_000);
    failDelivery = true;
    await runScheduled();
    await eventually(async () =>
      Boolean(await connection.collection('deliveries').findOne({ status: 'failed' })),
    );
    expect(
      await connection.collection('events').countDocuments({ reportedAt: { $exists: true } }),
    ).toBe(0);
    failDelivery = false;
    await eventually(
      async () =>
        Boolean(
          await connection
            .collection('briefings')
            .findOne({ completedAt: { $exists: true }, audioStatus: 'delivered' }),
        ),
      15_000,
    );
    expect(openaiCalls).toBe(1); // Retry reused the persisted generated report.
    expect(voiceCalls).toBe(1);
    expect(briefingInputs[0]).toHaveLength(6);
    const briefing = await connection.collection('briefings').findOne();
    expect(briefing?.jobKey).toContain(`repeat:${BRIEFING_SCHEDULER_ID}:`);
    expect(await connection.collection('deliveries').findOne({ channel: 'text' })).toMatchObject({
      attempts: 2,
      status: 'delivered',
    });
    expect(
      await connection.collection('events').countDocuments({ reportedAt: { $exists: true } }),
    ).toBe(6);
    const next = (await queues.briefing.getJobScheduler(BRIEFING_SCHEDULER_ID))?.next;
    child!.kill('SIGTERM');
    expect(await exited).toBe(0);
    updates = [];
    start(overrides);
    await ready();
    expect(await queues.briefing.getJobSchedulersCount()).toBe(1);
    expect((await queues.briefing.getJobScheduler(BRIEFING_SCHEDULER_ID))?.next).toBe(next);
    const syncCount = githubSyncs;
    await queues.sync.add('sync', {});
    await eventually(async () => githubSyncs > syncCount);
    await eventually(async () => (await queues.sync.getActiveCount()) === 0);
    expect(await connection.collection('events').countDocuments()).toBe(6);
    await runScheduled();
    await eventually(
      async () =>
        (await connection
          .collection('briefings')
          .countDocuments({ completedAt: { $exists: true } })) === 2,
    );
    expect(openaiCalls).toBe(2);
    expect(briefingInputs[1]).toEqual([]);
    expect(voiceCalls).toBe(2);
    expect((await queues.briefing.getJobScheduler(BRIEFING_SCHEDULER_ID))?.every).toBe(
      8 * 3600_000,
    );
    expect(output).not.toMatch(/fixture-token|fixture-key|fixture-github/);
  }, 60_000);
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
