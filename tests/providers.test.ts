import { describe, it, expect, vi, afterEach } from 'vitest';
import OpenAI from 'openai';
import { parseEnv } from '../src/config/env.js';
import { createProvider } from '../src/ai/providers/provider.factory.js';
import { LocalProvider } from '../src/ai/providers/local.provider.js';
import { GroqProvider } from '../src/ai/providers/groq.provider.js';
import { OpenAIProvider } from '../src/ai/providers/openai.provider.js';
import type { Request } from '../src/ai/providers/llm.types.js';
const env = {
  MONGODB_URI: 'mongodb://localhost/test',
  REDIS_URL: 'redis://localhost',
  TELEGRAM_OWNER_ID: '1',
  ASSISTANT_MODE: 'explicit-fallback',
  TELEGRAM_BOT_TOKEN: 'test',
};
const request: Request = {
  instructions: 'Test',
  messages: [{ role: 'user', content: 'synthetic' }],
  tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
};
afterEach(() => vi.unstubAllGlobals());
describe('provider routing and contracts', () => {
  it('selects OpenAI by default and requires credentials only for the selected features', () => {
    expect(() => parseEnv(env)).toThrow();
    expect(
      createProvider(parseEnv({ ...env, OPENAI_MODEL: 'gpt-4.1-mini', OPENAI_API_KEY: 'test' })),
    ).toBeInstanceOf(OpenAIProvider);
    const local = { ...env, LLM_PROVIDER: 'local', LOCAL_LLM_MODEL: 'fixture' };
    expect(createProvider(parseEnv(local))).toBeInstanceOf(LocalProvider);
    expect(() =>
      parseEnv({
        ...local,
        ENABLE_VOICE_BRIEFINGS: 'true',
        OPENAI_TTS_MODEL: 'tts',
        OPENAI_TTS_VOICE: 'alloy',
      }),
    ).toThrow();
    expect(() => parseEnv({ ...env, LLM_PROVIDER: 'groq', GROQ_MODEL: 'test' })).toThrow();
    expect(
      createProvider(
        parseEnv({ ...env, LLM_PROVIDER: 'groq', GROQ_MODEL: 'test', GROQ_API_KEY: 'test' }),
      ),
    ).toBeInstanceOf(GroqProvider);
  });
  it('normalizes Groq function calls and sends correlated results', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              tool_calls: [
                { type: 'function', id: '1', function: { name: 'read', arguments: '{}' } },
              ],
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [{ finish_reason: 'stop', message: { content: 'answer' } }],
      });
    const p = new GroqProvider(
      { chat: { completions: { create } } } as unknown as OpenAI,
      'openai/gpt-oss-20b',
      500,
      100,
    );
    const answer = await p.generate(request);
    expect(answer.calls).toEqual([{ id: '1', name: 'read', arguments: '{}' }]);
    await p.generate({
      ...request,
      messages: [
        ...request.messages,
        answer,
        { role: 'tool', id: '1', name: 'read', content: 'ok' },
      ],
    });
    expect(create.mock.calls[1]![0].messages.at(-1)).toMatchObject({
      tool_call_id: '1',
      role: 'tool',
    });
  });
  it('rejects unsupported schema requests and strips provider error bodies', async () => {
    const create = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('secret api key'), { status: 401 }));
    const p = new GroqProvider(
      { chat: { completions: { create } } } as unknown as OpenAI,
      'llama-3.1-8b-instant',
      500,
      100,
    );
    await expect(
      p.generate({ ...request, format: { name: 'briefing', schema: {} } }),
    ).rejects.toThrow('LLM_SCHEMA_UNSUPPORTED');
    expect(create).not.toHaveBeenCalled();
    await expect(p.generate(request)).rejects.toMatchObject({
      message: 'LLM_ACCESS_DENIED',
      status: 401,
    });
    await expect(p.generate({ ...request, signal: AbortSignal.abort() })).rejects.toThrow(
      'LLM_CANCELLED',
    );
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('checks Ollama model metadata before sending private context', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ capabilities: ['completion'] }))
      .mockResolvedValueOnce(Response.json({ remote_host: 'cloud', capabilities: ['tools'] }));
    vi.stubGlobal('fetch', fetch);
    const p = new LocalProvider('http://localhost:11434', 'fixture', 500, 100);
    await expect(p.generate(request)).rejects.toThrow('LLM_TOOLS_UNSUPPORTED');
    await expect(p.generate(request)).rejects.toThrow('LLM_LOCAL_MODEL_REQUIRED');
    expect(
      fetch.mock.calls.every(
        ([url, init]) => url.endsWith('/api/show') && !init.body.includes('synthetic'),
      ),
    ).toBe(true);
  });
  it('sends an Ollama schema and output limit and normalizes native tool arguments', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ capabilities: ['tools', 'completion'] }))
      .mockResolvedValueOnce(
        Response.json({
          done: true,
          done_reason: 'stop',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ function: { name: 'read', arguments: { id: 3 } } }],
          },
        }),
      );
    vi.stubGlobal('fetch', fetch);
    const p = new LocalProvider('http://localhost:11434', 'fixture', 500, 99);
    expect(
      (await p.generate({ ...request, format: { name: 'test', schema: { type: 'object' } } }))
        .calls?.[0],
    ).toMatchObject({ name: 'read', arguments: '{"id":3}' });
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toMatchObject({
      format: { type: 'object' },
      options: { num_predict: 99 },
      stream: false,
    });
  });
  it('bounds local discovery and chat under one timeout', async () => {
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(new Error('timeout'))),
        ),
    );
    await expect(
      new LocalProvider('http://localhost', 'fixture', 20, 100).generate(request),
    ).rejects.toThrow('LLM_TIMEOUT');
  });
});
