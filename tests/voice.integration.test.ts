import { telegramVoice } from '../src/voice/transport.js';
import { afterAll, beforeAll, expect, it, describe, vi } from 'vitest';
import mongoose from 'mongoose';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { createBot } from '../src/bot/telegram.bot.js';
import type { Update } from 'telegraf/types';
import { Telegram } from 'telegraf';
import { parseEnv } from '../src/config/env.js';
import { VoiceConversation } from '../src/voice/conversation.js';
import { SessionService } from '../src/conversation/session.service.js';
import { AssistantService } from '../src/ai/assistant.service.js';
import { ToolExecutor } from '../src/ai/tools/tool.executor.js';
import { Preference } from '../src/models/Preference.model.js';
import { VoiceJob } from '../src/models/VoiceJob.model.js';
import { StoredMessage } from '../src/models/Message.model.js';
import { Conversation } from '../src/models/Conversation.model.js';
import { wav } from '../src/voice/audio.js';
describe.skipIf(process.env.RUN_INTEGRATION_TESTS !== 'true')('mixed conversation worker', () => {
  const ownerId = 42,
    actor = { userId: 42, chatId: 42, chatType: 'private' };
  let service: VoiceConversation, redis: Redis;
  let db: string;
  let env: ReturnType<typeof parseEnv>;
  const prefix = 'voice-' + randomUUID();
  const speech = {
    transcribe: vi.fn(async () => ({
      text: 'synthetic question',
      provider: 'fixture',
      language: 'en' as const,
      milliseconds: 1,
    })),
    synthesize: vi.fn(async () => ({
      audio: Buffer.from('ID3fixture'),
      mime: 'audio/mpeg' as const,
      provider: 'fixture',
      milliseconds: 1,
    })),
  };
  const telegram = {
    sendChatAction: vi.fn(async () => true),
    getFileLink: vi.fn(async () => new URL('https://api.telegram.org/file/bottest/voice/file')),
    sendMessage: vi.fn(async () => ({})),
    sendVoice: vi.fn(async () => ({})),
  };
  const generate = vi.fn(async () => ({
    role: 'assistant' as const,
    content: 'A synthetic answer.',
  }));
  beforeAll(async () => {
    const uri = process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27018/chief_test';
    if (!new URL(uri).pathname.endsWith('_test')) throw new Error('test database required');
    db = 'voice_' + randomUUID().replaceAll('-', '') + '_test';
    await mongoose.connect(uri, { dbName: db });
    await Promise.all([
      Conversation.init(),
      Preference.init(),
      StoredMessage.init(),
      VoiceJob.init(),
    ]);
    env = parseEnv({
      MONGODB_URI: uri,
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6380',
      TELEGRAM_OWNER_ID: '42',
      TELEGRAM_BOT_TOKEN: 'test',
      LLM_PROVIDER: 'local',
      LOCAL_LLM_MODEL: 'fixture',
      ENABLE_VOICE_INPUT: 'true',
      WHISPER_MODEL_PATH: '/fixture',
      TTS_PROVIDER: 'piper',
      PIPER_MODEL_PATH: '/fixture',
      QUEUE_PREFIX: prefix,
    });
    redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
    const sessions = new SessionService(env, redis);
    const assistant = new AssistantService(
      { model: 'fixture', capabilities: async () => ({ tools: true, structured: true }), generate },
      env,
      new ToolExecutor(new Map(), ownerId),
      sessions,
    );
    service = new VoiceConversation(
      env,
      speech,
      assistant,
      sessions,
      telegramVoice(env, telegram as unknown as Telegram),
      redis,
    );
    await Preference.create({ ownerId, chatId: ownerId, timezone: 'UTC' });
    vi.stubGlobal('fetch', async () => new Response(new Uint8Array(wav(Buffer.alloc(3200)))));
    await service.start(redis);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await service?.close();
    if (redis) {
      const keys = await redis.keys(prefix + ':*');
      if (keys.length) await redis.del(...keys);
      await redis.quit();
    }
    if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  it('authorizes before downloading, serializes mixed turns and deduplicates replay', async () => {
    await expect(
      service.accept({ ...actor, userId: 2 }, { id: 1, updateId: 1, fileId: 'x' }),
    ).rejects.toThrow('UNAUTHORIZED');
    expect(telegram.getFileLink).not.toHaveBeenCalled();
    await service.accept(actor, { id: 2, updateId: 2, fileId: 'fake' });
    await service.accept(actor, { id: 3, updateId: 3, text: 'follow up' });
    await vi.waitFor(
      async () => expect(await VoiceJob.countDocuments({ ownerId, state: 'completed' })).toBe(2),
      { timeout: 8000 },
    );
    await service.accept(actor, { id: 2, updateId: 2, fileId: 'fake' });
    const messages = await StoredMessage.find({ ownerId }).sort({ sequence: 1 });
    expect(messages.map((m) => m.content)).toEqual([
      'synthetic question',
      'A synthetic answer.',
      'follow up',
      'A synthetic answer.',
    ]);
    expect(new Set(messages.map((m) => m.conversationId)).size).toBe(1);
    expect(speech.transcribe).toHaveBeenCalledOnce();
    expect(telegram.sendVoice).toHaveBeenCalledOnce();
    expect(telegram.sendMessage).toHaveBeenCalledOnce();
  });
  it('handles ambiguous Telegram sends without replaying and honors cancellation watermarks', async () => {
    telegram.sendVoice.mockRejectedValueOnce(new Error('synthetic timeout'));
    await service.accept(actor, { id: 4, updateId: 4, fileId: 'fake' });
    await vi.waitFor(
      async () =>
        expect((await VoiceJob.findOne({ ownerId, messageId: 4 }))?.state).toBe('delivery_unknown'),
      { timeout: 5000 },
    );
    await service.cancel(8);
    await service.accept(actor, { id: 7, updateId: 7, fileId: 'fake' });
    expect(await VoiceJob.exists({ ownerId, messageId: 7 })).toBeNull();
  });
  it('falls back to the stored answer and reuses a saved transcription after interruption', async () => {
    const initial = generate.mock.calls.length,
      transcriptions = speech.transcribe.mock.calls.length;
    speech.synthesize
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'));
    await VoiceJob.create({
      ownerId,
      messageId: 9,
      updateId: 9,
      fileId: 'recover',
      transcript: 'persisted transcript',
      state: 'response_saved',
    });
    await service.accept(actor, { id: 10, updateId: 10, text: 'next' });
    await vi.waitFor(
      async () => expect((await VoiceJob.findOne({ ownerId, messageId: 9 }))?.state).toBe('failed'),
      { timeout: 5000 },
    );
    expect(speech.transcribe.mock.calls.length).toBe(transcriptions);
    expect(await StoredMessage.countDocuments({ ownerId, transportId: '9' })).toBe(2);
    expect(telegram.sendMessage).toHaveBeenCalledWith(ownerId, 'A synthetic answer.');
    await vi.waitFor(async () =>
      expect((await VoiceJob.findOne({ ownerId, messageId: 10 }))?.state).toBe('completed'),
    );
    expect(generate).toHaveBeenCalledTimes(initial + 2);
  });
  it('cancels work during transcription before reasoning or delivery', async () => {
    const before = generate.mock.calls.length;
    let entered!: () => void;
    const started = new Promise<void>((r) => (entered = r));
    speech.transcribe.mockImplementationOnce(async (...args: unknown[]) => {
      const signal = args[1] as AbortSignal;
      entered();
      return new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }),
      );
    });
    await service.accept(actor, { id: 11, updateId: 11, fileId: 'fake' });
    await started;
    await service.cancel(12);
    expect((await VoiceJob.findOne({ ownerId, messageId: 11 }))?.state).toBe('cancelled');
    expect(generate).toHaveBeenCalledTimes(before);
  });
  it('routes authorized Telegram audio and persists replay-safe voice settings', async () => {
    const api = vi
      .spyOn(Telegram.prototype, 'callApi')
      .mockResolvedValue({ message_id: 1 } as never);
    const turn = vi.fn(async () => undefined);
    const bot = createBot(env, {
      turn,
      brief: async () => {},
      status: async () => '',
      session: async () => '',
      chat: async () => '',
    });
    bot.botInfo = {
      id: 1234,
      is_bot: true,
      first_name: 'Chief',
      username: 'fixture',
      can_join_groups: false,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
    };
    const update = (id: number, uid: number, data: object) =>
      ({
        update_id: id,
        message: {
          message_id: id,
          date: 1,
          chat: { type: 'private', id: uid },
          from: { id: uid, is_bot: false, first_name: 'Owner' },
          ...data,
        },
      }) as Update;
    const audio = {
      voice: { file_id: 'fixture', file_unique_id: 'unique', duration: 1, file_size: 100 },
    };
    const cmd = (text: string) => ({
      text,
      entities: [{ type: 'bot_command', offset: 0, length: text.length }],
    });
    try {
      await bot.handleUpdate(update(20, 99, audio));
      expect(turn).not.toHaveBeenCalled();
      await bot.handleUpdate(update(21, 42, audio));
      expect(turn).toHaveBeenCalledWith(actor, {
        id: 21,
        updateId: 21,
        fileId: 'fixture',
        seconds: 1,
        bytes: 100,
      });
      await bot.handleUpdate(update(22, 42, cmd('/voice')));
      await bot.handleUpdate(update(23, 42, cmd('/transcript')));
      await bot.handleUpdate(update(23, 42, cmd('/transcript')));
      expect(await Preference.findOne({ ownerId })).toMatchObject({
        replyMode: 'always_voice',
        accompanyingText: true,
      });
      await bot.handleUpdate(update(24, 42, cmd('/text')));
      expect((await Preference.findOne({ ownerId }))?.replyMode).toBe('text_only');
    } finally {
      api.mockRestore();
    }
  });
});
