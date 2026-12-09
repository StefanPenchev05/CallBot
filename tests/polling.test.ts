import { expect, it, vi } from 'vitest';
import type { Update } from 'telegraf/types';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Telegraf } from 'telegraf';
import { pollTelegram, telegramPollingApi } from '../src/bot/polling.js';

it('replays a partially admitted batch from zero after interruption, then confirms and forgets the offset', async () => {
  const batch = [11, 12].map((update_id) => ({ update_id }) as Update);
  const admitted = new Set<number>();
  const offsets: number[] = [];
  const stop = new AbortController();
  const io = {
    initialize: async () => {},
    renew: async () => {},
    ready: vi.fn(),
    read: async (offset: number) => {
      offsets.push(offset);
      if (offsets.length === 4) stop.abort();
      return offset ? [] : batch;
    },
    admit: async (update: Update) => {
      if (update.update_id === 12 && offsets.length === 1) throw Error('interrupted');
      admitted.add(update.update_id);
    },
  };
  await expect(pollTelegram(io, stop.signal)).rejects.toThrow('interrupted');
  expect([...admitted]).toEqual([11]);
  await pollTelegram(io, stop.signal);
  expect(offsets).toEqual([0, 0, 13, 0]);
  expect([...admitted]).toEqual([11, 12]);
});

it('cancels the actual Telegram SDK HTTP transport while a long poll is outstanding', async () => {
  const local = createServer();
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  const bot = new Telegraf('999:synthetic', {
    telegram: { apiRoot: 'http://127.0.0.1:' + (local.address() as { port: number }).port },
  });
  const stop = new AbortController();
  try {
    const incoming = once(local, 'request');
    const read = telegramPollingApi(bot).read(0, stop.signal);
    const [request] = await incoming;
    expect(request.url).toBe('/bot999:synthetic/getUpdates');
    stop.abort();
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    stop.abort();
    local.closeAllConnections();
    await new Promise<void>((resolve) => local.close(() => resolve()));
  }
});

it('stops admission if the fencing lease is lost during a poll', async () => {
  const renew = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('lost'));
  const admit = vi.fn();
  await expect(
    pollTelegram(
      {
        renew,
        admit,
        ready: vi.fn(),
        initialize: async () => {},
        read: async () => [{ update_id: 1 } as Update],
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow('lost');
  expect(admit).not.toHaveBeenCalled();
});

it('resumes at the earliest unconfirmed update after a lost acknowledgment response', async () => {
  const stop = new AbortController();
  const offsets: number[] = [];
  const ready = vi.fn();
  await pollTelegram(
    {
      renew: async () => {},
      initialize: async () => {},
      admit: async () => {},
      ready,
      read: async (offset) => {
        offsets.push(offset);
        if (offsets.length === 1) return [{ update_id: 50 } as Update];
        if (offsets.length === 2) throw Object.assign(Error('interrupted'), { status: 503 });
        stop.abort();
        return [];
      },
    },
    stop.signal,
  );
  expect(offsets).toEqual([0, 51, 0]);
  expect(ready.mock.calls).toEqual([[true], [false]]);
});
