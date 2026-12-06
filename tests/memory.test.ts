import { expect, it, vi } from 'vitest';
import { MemoryService } from '../src/conversation/memory.service.js';
import type { LlmProvider } from '../src/ai/providers/llm.types.js';
const scope = { ownerId: 1, conversationId: 'fixture' };
const rows = Array.from({ length: 8 }, (_, i) => ({
  sequence: i + 1,
  role: 'user' as const,
  content: String(i).repeat(1900),
}));
function setup() {
  const generate = vi
    .fn()
    .mockResolvedValue({ role: 'assistant', content: 'Retain the decision.' });
  const store = {
    recent: vi.fn(async (_scope: typeof scope, after: number, before: number) =>
      rows.filter((r) => r.sequence > after && r.sequence < before).reverse(),
    ),
    older: vi.fn(async (_scope: typeof scope, after: number, before: number) =>
      rows.filter((r) => r.sequence > after && r.sequence < before),
    ),
    checkpoint: vi.fn(async () => true),
  };
  return {
    generate,
    store,
    memory: new MemoryService({ generate } as unknown as LlmProvider, 16000, store),
  };
}
const current = { sequence: 9, content: 'x'.repeat(8000) };
it('checkpoints only summarized rows and keeps the current message once within budget', async () => {
  const { memory, store, generate } = setup();
  const build = (summary: string, checkpoint: number) =>
    memory.context(
      scope,
      { summary, checkpoint },
      current,
      'UTC',
      'b'.repeat(30000),
      new AbortController().signal,
    );
  const msgs = await build('', 0);
  expect(store.checkpoint).toHaveBeenCalledExactlyOnceWith(scope, 0, 6, 'Retain the decision.');
  expect(msgs[0]?.content).toContain('Retain the decision.');
  expect(msgs.at(-1)?.content).toBe(current.content);
  expect(msgs.reduce((n, m) => n + m.content.length, 0)).toBeLessThanOrEqual(16000);
  expect(msgs.slice(1, -1).map((m) => m.content)).toEqual(rows.slice(-2).map((m) => m.content));
  await build('Retain the decision.', 6);
  expect(generate).toHaveBeenCalledTimes(1);
});
it('keeps the previous checkpoint and recent context after a summary failure', async () => {
  const { memory, store, generate } = setup();
  generate.mockRejectedValue(new Error('offline'));
  const context = await memory.context(
    scope,
    { summary: 'old decision', checkpoint: 1 },
    current,
    'UTC',
    '',
    new AbortController().signal,
  );
  expect(store.checkpoint).not.toHaveBeenCalled();
  expect(context[0]?.content).toContain('old decision');
  expect(context.at(-1)?.content).toBe(current.content);
});
