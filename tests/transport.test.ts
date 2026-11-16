import { describe, it, expect, vi } from 'vitest';
import http from 'node:http';
import type OpenAI from 'openai';
import { checkHttp } from '../src/integrations/monitoring/monitoring.service.js';
import { applicationSchema } from '../src/config/env.js';
import { VoiceService } from '../src/ai/voice.service.js';
import { splitText } from '../src/delivery/telegram.delivery.js';
import { withAbort } from '../src/utils/async.js';
describe('transport adapters', () => {
  it('checks HTTP, refuses redirects, and enforces timeouts on real local sockets', async () => {
    let redirectTargetCalls = 0;
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/target' });
        res.end();
      } else if (req.url === '/slow') {
        /* Deliberately never answer; client must abort. */
      } else {
        if (req.url === '/target') redirectTargetCalls++;
        res.end('ok');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server port');
    const app = applicationSchema.parse({
      id: 'local',
      name: 'Local',
      url: `http://127.0.0.1:${address.port}`,
      allowPrivateNetwork: true,
      timeoutMs: 150,
    });
    try {
      expect(await checkHttp(app)).toMatchObject({ ok: true, statusCode: 200 });
      expect(await checkHttp({ ...app, url: `${app.url}/redirect` })).toMatchObject({
        ok: false,
        statusCode: 302,
      });
      expect(redirectTargetCalls).toBe(0);
      expect(await checkHttp({ ...app, url: `${app.url}/slow` })).toMatchObject({
        ok: false,
        reason: 'TIMEOUT',
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it('requests Telegram-supported MP3 and rejects mislabeled bytes', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce(new Response(new Uint8Array([0x49, 0x44, 0x33, 0, 0])))
      .mockResolvedValueOnce(new Response('not audio'));
    const voice = new VoiceService(
      { audio: { speech: { create } } } as unknown as OpenAI,
      'speech-model',
      'configured-voice',
    );
    expect((await voice.generate('Hello')).subarray(0, 3).toString()).toBe('ID3');
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'speech-model',
        voice: 'configured-voice',
        response_format: 'mp3',
      }),
    );
    await expect(voice.generate('Hello')).rejects.toThrow('INVALID_AUDIO');
  });
  it('splits long Unicode reports without breaking surrogate pairs', () => {
    const text = '🙂'.repeat(4000);
    const parts = splitText(text);
    expect(parts.join('')).toBe(text);
    expect(parts.every((part) => part.length <= 3500)).toBe(true);
    expect(parts.every((part) => Array.from(part).every((character) => character === '🙂'))).toBe(
      true,
    );
  });
  it('does not start a tool operation after the conversation deadline', async () => {
    const operation = vi.fn();
    await expect(withAbort(operation, AbortSignal.abort())).rejects.toThrow();
    expect(operation).not.toHaveBeenCalled();
  });
});
