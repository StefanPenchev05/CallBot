import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { parseEnv } from '../src/config/env.js';
import { assertOwner, ownerAuth } from '../src/bot/middleware/owner-auth.middleware.js';
import { createApp } from '../src/app.js';
import type { Context } from 'telegraf';
const base = {
  MONGODB_URI: 'mongodb://localhost/test',
  REDIS_URL: 'redis://localhost:6379',
  TELEGRAM_BOT_TOKEN: 'test',
  TELEGRAM_OWNER_ID: '123',
  OPENAI_API_KEY: 'test',
  OPENAI_MODEL: 'test-model',
};
describe('foundation', () => {
  it('disables missing optional integrations', () => {
    expect(parseEnv(base)).toMatchObject({
      ENABLE_GMAIL: false,
      ENABLE_GITHUB: false,
      ENABLE_VOICE_BRIEFINGS: false,
    });
    expect(
      parseEnv({ ...base, ENABLE_GMAIL: 'false', GOOGLE_CLIENT_ID: 'unused' }).ENABLE_GMAIL,
    ).toBe(false);
  });
  it('rejects incomplete enabled integrations and unsafe config', () => {
    expect(() => parseEnv({ ...base, ENABLE_GMAIL: 'true' })).toThrow();
    expect(() => parseEnv({ ...base, ENABLE_VOICE_BRIEFINGS: 'true' })).toThrow();
    expect(() => parseEnv({ ...base, USER_TIMEZONE: 'invalid' })).toThrow();
    expect(() => parseEnv({ ...base, NODE_ENV: 'production' })).toThrow();
  });
  it('independently authorizes private owner operations', () => {
    expect(() => assertOwner({ userId: 123, chatId: 123, chatType: 'private' }, 123)).not.toThrow();
    expect(() => assertOwner({ userId: 123, chatId: -1, chatType: 'group' }, 123)).toThrow();
    expect(() => assertOwner({ userId: 1, chatId: 1, chatType: 'private' }, 123)).toThrow();
  });
  it('blocks unauthorized users before calling downstream services', async () => {
    const next = vi.fn();
    await ownerAuth(123)({ from: { id: 1 }, chat: { id: 1, type: 'private' } } as Context, next);
    expect(next).not.toHaveBeenCalled();
  });
  it('reports readiness only when required dependencies are available', async () => {
    await request(createApp({ ready: async () => false }))
      .get('/health/ready')
      .expect(503, { status: 'unavailable' });
    await request(createApp({ ready: async () => true }))
      .get('/health/ready')
      .expect(200);
    await request(createApp({ ready: async () => false }))
      .get('/health/live')
      .expect(200);
  });
  it('verifies Telegram webhook secrets before invoking the bot', async () => {
    const handle = vi.fn();
    const app = createApp({ ready: async () => true, telegram: { secret: 'secret', handle } });
    await request(app).post('/webhooks/telegram').send({ update_id: 1 }).expect(403);
    expect(handle).not.toHaveBeenCalled();
    await request(app)
      .post('/webhooks/telegram')
      .set('X-Telegram-Bot-Api-Secret-Token', 'secret')
      .send({ update_id: 1 })
      .expect(200);
    expect(handle).toHaveBeenCalledOnce();
  });
});
