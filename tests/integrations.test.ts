import { describe, it, expect, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { verifyGitHubSignature } from '../src/integrations/github/github.webhook.js';
import { GitHubClient } from '../src/integrations/github/github.client.js';
import { GmailSync, type GmailSyncStore } from '../src/integrations/gmail/gmail.sync.js';
import type { GmailClient, GmailMessage } from '../src/integrations/gmail/gmail.client.js';
import {
  transition,
  isPublicAddress,
  observationSchema,
  checkHttp,
} from '../src/integrations/monitoring/monitoring.service.js';
import { applicationSchema, parseEnv } from '../src/config/env.js';
import { AppError } from '../src/utils/errors.js';
import { encrypt, decrypt } from '../src/utils/encryption.js';
import { createToolRegistry } from '../src/ai/tools/tool.registry.js';
import { ToolExecutor } from '../src/ai/tools/tool.executor.js';
const app = applicationSchema.parse({
  id: 'app',
  name: 'Application',
  url: 'https://example.com/health',
});
const message: GmailMessage = {
  id: 'a',
  threadId: 'b',
  snippet: 'hello',
  labelIds: ['UNREAD'],
  internalDate: '1700000000000',
};
function gmailFixture(cursor?: string) {
  const store: GmailSyncStore = {
    cursor: vi.fn(async () => cursor),
    persist: vi.fn(async () => {}),
    deleted: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    fail: vi.fn(async () => {}),
  };
  const client: Pick<GmailClient, 'profile' | 'list' | 'message' | 'history'> = {
    profile: vi.fn(async () => ({ emailAddress: 'owner@example.com', historyId: '100' })),
    list: vi.fn(async () => ({ messages: [{ id: 'a' }] })),
    message: vi.fn(async () => message),
    history: vi.fn(async () => ({
      historyId: '200',
      history: [
        {
          messagesAdded: [{ message: { id: 'a' } }],
          labelsAdded: [],
          labelsRemoved: [],
          messagesDeleted: [],
        },
      ],
    })),
  };
  return { store, client, sync: new GmailSync(client, store, 7) };
}
describe('GitHub', () => {
  it('verifies raw-body HMAC and rejects malformed or changed deliveries', () => {
    const body = Buffer.from('{"test":true}');
    const sig = 'sha256=' + createHmac('sha256', 'secret').update(body).digest('hex');
    expect(verifyGitHubSignature(body, sig, 'secret')).toBe(true);
    expect(verifyGitHubSignature(Buffer.from('{}'), sig, 'secret')).toBe(false);
    for (const invalid of ['', 'sha256=abc', undefined, 'sha1=abcd'])
      expect(verifyGitHubSignature(body, invalid, 'secret')).toBe(false);
  });
  it('rejects repositories outside the allowlist before network access', async () => {
    const fetcher = vi.fn();
    await expect(
      new GitHubClient('private', ['owner/repo'], fetcher).issues('attacker/repo', 2),
    ).rejects.toThrow('REPOSITORY_NOT_ALLOWED');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
describe('Gmail durable cursor', () => {
  it('persists new messages before advancing history cursor', async () => {
    const { sync, store, client } = gmailFixture('100');
    await sync.run();
    expect(client.history).toHaveBeenCalledWith('100', undefined);
    expect(store.persist).toHaveBeenCalledWith(message, true);
    expect(store.commit).toHaveBeenCalledWith('200');
    expect(vi.mocked(store.persist).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(store.commit).mock.invocationCallOrder[0]!,
    );
  });
  it('does not advance history on durable storage failure', async () => {
    const { sync, store } = gmailFixture('100');
    vi.mocked(store.persist).mockRejectedValue(new Error('db unavailable'));
    await expect(sync.run()).rejects.toThrow();
    expect(store.commit).not.toHaveBeenCalled();
    expect(store.fail).toHaveBeenCalledOnce();
  });
  it('recovers an expired cursor with a full sync baseline captured before listing', async () => {
    const { sync, client, store } = gmailFixture('expired');
    vi.mocked(client.history).mockRejectedValue(new AppError('UPSTREAM_HTTP_ERROR', 404));
    await sync.run();
    expect(client.list).toHaveBeenCalledWith('newer_than:7d', undefined);
    expect(store.commit).toHaveBeenCalledWith('100');
    expect(vi.mocked(client.profile).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(client.list).mock.invocationCallOrder[0]!,
    );
  });
  it('follows history pages and commits only the terminal history ID', async () => {
    const { sync, client, store } = gmailFixture('100');
    vi.mocked(client.history)
      .mockResolvedValueOnce({ historyId: '150', nextPageToken: 'next', history: [] })
      .mockResolvedValueOnce({ historyId: '200', history: [] });
    await sync.run();
    expect(client.history).toHaveBeenNthCalledWith(2, '100', 'next');
    expect(store.commit).toHaveBeenCalledExactlyOnceWith('200');
  });
  it('updates unread state without classifying label changes as new mail', async () => {
    const { sync, client, store } = gmailFixture('100');
    vi.mocked(client.history).mockResolvedValue({
      historyId: '200',
      history: [
        {
          messagesAdded: [],
          labelsAdded: [],
          labelsRemoved: [{ message: { id: 'a' } }],
          messagesDeleted: [],
        },
      ],
    });
    await sync.run();
    expect(store.persist).toHaveBeenCalledWith(message, false);
  });
  it('encrypts refresh tokens with authenticated encryption', () => {
    const key = 'ab'.repeat(32);
    const stored = encrypt('secret-refresh-token', key);
    expect(stored).not.toContain('secret-refresh-token');
    expect(decrypt(stored, key)).toBe('secret-refresh-token');
    expect(() => decrypt(stored, 'cd'.repeat(32))).toThrow();
  });
});
describe('health monitoring', () => {
  it('starts unknown and emits one incident, one escalation, then a recovery', () => {
    let state = observationSchema.parse({});
    expect(state.health).toBe('unknown');
    const types: (string | undefined)[] = [];
    for (let i = 0; i < 6; i++) {
      const next = transition(
        app,
        state,
        { ok: false, latencyMs: 50, reason: 'TIMEOUT' },
        new Date(1000 + i),
      );
      types.push(next.event?.type);
      state = next.state;
    }
    expect(types.filter(Boolean)).toEqual(['monitoring.incident', 'monitoring.repeated_failure']);
    const recovery = transition(
      app,
      state,
      { ok: true, latencyMs: 10, statusCode: 200 },
      new Date(),
    );
    expect(recovery.event?.type).toBe('monitoring.recovery');
    expect(recovery.state.failures).toBe(0);
    expect(recovery.state.lastSuccessAt).toBeDefined();
  });
  it('blocks loopback, private, link-local and mapped IPv4 addresses', () => {
    for (const ip of [
      '127.0.0.1',
      '10.0.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '::1',
      'fc00::1',
      '::ffff:127.0.0.1',
      '100.64.0.1',
    ])
      expect(isPublicAddress(ip)).toBe(false);
    expect(isPublicAddress('8.8.8.8')).toBe(true);
  });
  it('does not connect to an untrusted private target', async () => {
    const result = await checkHttp({ ...app, url: 'http://127.0.0.1:1' });
    expect(result.reason).toBe('MONITOR_TARGET_BLOCKED');
  });
});
describe('read-only tools', () => {
  const env = parseEnv({
    MONGODB_URI: 'mongodb://localhost/test',
    REDIS_URL: 'redis://localhost:6379',
    TELEGRAM_BOT_TOKEN: 'test',
    TELEGRAM_OWNER_ID: '123',
    OPENAI_API_KEY: 'test',
    OPENAI_MODEL: 'model',
    ENABLE_GITHUB: 'true',
    GITHUB_TOKEN: 'private',
    GITHUB_REPOSITORIES: 'owner/repo',
  });
  const actor = { userId: 123, chatId: 123, chatType: 'private' };
  function tools() {
    const fetcher = vi.fn();
    const gmail = vi.fn();
    const registry = createToolRegistry(env, {
      gmail,
      github: new GitHubClient('private', ['owner/repo'], fetcher),
      statuses: async () => [],
    });
    return { executor: new ToolExecutor(registry, 123), registry, fetcher, gmail };
  }
  it('validates arguments, rejects unknown tools and blocks non-allowlisted resources', async () => {
    const { executor, fetcher } = tools();
    expect(
      await executor.execute('get_github_issues', '{"repository":"owner/repo","limit":999}', actor),
    ).toMatchObject({ code: 'INVALID_TOOL_INPUT' });
    expect(
      await executor.execute('get_github_issues', '{"repository":"evil/repo","limit":2}', actor),
    ).toMatchObject({ code: 'REPOSITORY_NOT_ALLOWED' });
    expect(await executor.execute('execute_shell', '{}', actor)).toMatchObject({
      code: 'TOOL_NOT_ALLOWED',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('enforces authorization even when invoking an individual tool directly', async () => {
    const { registry, fetcher } = tools();
    await expect(
      registry
        .get('get_github_issues')!
        .execute({ repository: 'owner/repo', limit: 1 }, { ...actor, userId: 99 }),
    ).rejects.toThrow('UNAUTHORIZED');
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('returns unknown when an optional source is disabled', async () => {
    const { executor, gmail } = tools();
    expect(
      await executor.execute('get_recent_emails', '{"limit":5,"unreadOnly":false}', actor),
    ).toEqual({ status: 'unknown', code: 'SOURCE_UNAVAILABLE' });
    expect(gmail).not.toHaveBeenCalled();
  });
});
