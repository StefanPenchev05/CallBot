import { describe, it, expect, vi } from 'vitest';
import { Telegram } from 'telegraf';
import { parseEnv } from '../src/config/env.js';
import {
  runSmokeChecks,
  smokeFailure,
  probeTelegram,
  type SmokeProbes,
} from '../src/diagnostics/smoke.js';
const env = {
  MONGODB_URI: 'mongodb://localhost/test',
  REDIS_URL: 'redis://localhost:6379',
  ASSISTANT_MODE: 'explicit-fallback',
  TELEGRAM_BOT_TOKEN: 'fake-secret-token',
  TELEGRAM_OWNER_ID: '123',
  OPENAI_API_KEY: 'fake-openai-secret',
  OPENAI_MODEL: 'test-model',
  ENABLE_GMAIL: 'false',
  ENABLE_GITHUB: 'false',
};
function probes(): SmokeProbes {
  return {
    mongodb: vi.fn(async () => {}),
    redis: vi.fn(async () => {}),
    telegram: vi.fn(async () => {}),
    reasoning: vi.fn(async () => {}),
  };
}
describe('development smoke checks', () => {
  it('rejects incomplete configuration without contacting any service or printing values', async () => {
    const checks = probes();
    const results = await runSmokeChecks({ ...env, OPENAI_MODEL: '' }, false, checks);
    expect(results[0]).toMatchObject({
      status: 'FAIL',
      detail: expect.stringContaining('OPENAI_MODEL'),
    });
    expect(results.slice(1).every((r) => r.status === 'SKIP')).toBe(true);
    expect(Object.values(checks).every((probe) => vi.mocked(probe).mock.calls.length === 0)).toBe(
      true,
    );
    expect(JSON.stringify(results)).not.toContain('fake-secret');
  });
  it('runs with only mandatory providers configured', async () => {
    const checks = probes();
    const results = await runSmokeChecks(env, false, checks);
    expect(results.every((r) => r.status === 'PASS')).toBe(true);
    expect(results[0]?.detail).toContain('Gmail disabled; GitHub disabled');
    for (const probe of Object.values(checks)) expect(probe).toHaveBeenCalledOnce();
  });
  it('labels local-only checks as unverified for real providers', async () => {
    const checks = probes();
    const results = await runSmokeChecks(env, true, checks);
    expect(checks.telegram).not.toHaveBeenCalled();
    expect(checks.reasoning).not.toHaveBeenCalled();
    expect(results.filter((r) => r.status === 'SKIP').map((r) => r.check)).toEqual([
      'telegram',
      'reasoning',
    ]);
  });
  it('continues independent diagnostics after failure and never exposes credential-bearing errors', async () => {
    const checks = probes();
    vi.mocked(checks.mongodb).mockRejectedValue(new Error('mongodb://user:secret@host/db'));
    vi.mocked(checks.telegram).mockRejectedValue(
      new Error('https://api.telegram.org/botfake-secret-token/getMe'),
    );
    vi.mocked(checks.reasoning).mockRejectedValue({
      status: 401,
      message: 'Bearer fake-openai-secret',
    });
    const results = await runSmokeChecks(env, false, checks);
    expect(results.find((r) => r.check === 'redis')?.status).toBe('PASS');
    expect(results.filter((r) => r.status === 'FAIL')).toHaveLength(3);
    expect(JSON.stringify(results)).not.toMatch(/fake-secret|fake-openai|user:secret/);
    expect(results.find((r) => r.check === 'reasoning')?.detail).toContain('401');
    expect(smokeFailure('reasoning', { status: 429 })).toContain('quota');
  });
  it('checks Telegram without consuming updates, sending messages, or changing webhooks', async () => {
    const call = vi
      .spyOn(Telegram.prototype, 'callApi')
      .mockResolvedValueOnce({ id: 999, is_bot: true } as never)
      .mockResolvedValueOnce({ url: '' } as never);
    try {
      await probeTelegram(parseEnv(env));
      expect(call.mock.calls.map((args) => args[0])).toEqual(['getMe', 'getWebhookInfo']);
    } finally {
      call.mockRestore();
    }
  });
  it('detects a wrong owner ID and an existing webhook without disclosing its URL', async () => {
    const call = vi.spyOn(Telegram.prototype, 'callApi');
    try {
      call.mockResolvedValueOnce({ id: 123, is_bot: true } as never);
      await expect(probeTelegram(parseEnv(env))).rejects.toThrow('SMOKE_OWNER_IS_BOT');
      call
        .mockResolvedValueOnce({ id: 999, is_bot: true } as never)
        .mockResolvedValueOnce({ url: 'https://private.example/webhook?secret=hidden' } as never);
      const results = await runSmokeChecks(env, false, { ...probes(), telegram: probeTelegram });
      expect(results.find((result) => result.check === 'telegram')?.status).toBe('FAIL');
      expect(JSON.stringify(results)).not.toContain('private.example');
      expect(JSON.stringify(results)).not.toContain('hidden');
    } finally {
      call.mockRestore();
    }
  });
});
