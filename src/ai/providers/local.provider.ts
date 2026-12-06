import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Provider } from './llm.provider.js';
import type { Request, AssistantMessage } from './llm.types.js';
import { AppError } from '../../utils/errors.js';
const replySchema = z.object({
  done: z.literal(true),
  done_reason: z.literal('stop'),
  message: z.object({
    role: z.literal('assistant'),
    content: z.string(),
    thinking: z.string().optional(),
    tool_calls: z
      .array(
        z.object({
          function: z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()) }),
        }),
      )
      .optional(),
  }),
});
export class LocalProvider extends Provider {
  private readonly thinking = new WeakMap<AssistantMessage, string>();
  constructor(
    private readonly base: string,
    model: string,
    timeout: number,
    tokens: number,
  ) {
    super(model, timeout, tokens);
  }
  private async post(path: string, body: object, signal: AbortSignal) {
    const res = await fetch(this.base.replace(/\/$/, '') + path, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.model, ...body }),
      signal,
    });
    if (!res.ok) throw Object.assign(new Error(), { status: res.status });
    return (await res.json()) as unknown;
  }
  protected async describe(signal: AbortSignal) {
    const info = z
      .object({
        capabilities: z.array(z.string()),
        remote_model: z.string().optional(),
        remote_host: z.string().optional(),
      })
      .safeParse(await this.post('/api/show', {}, signal));
    if (
      !info.success ||
      info.data.remote_model ||
      info.data.remote_host ||
      /:cloud$|-cloud$/.test(this.model)
    )
      throw new AppError('LLM_LOCAL_MODEL_REQUIRED');
    return {
      tools: info.data.capabilities.includes('tools'),
      structured: info.data.capabilities.includes('completion') ? ('request' as const) : false,
    };
  }
  protected async complete(
    r: Request,
    signal: AbortSignal,
    tokens: number,
  ): Promise<AssistantMessage> {
    const messages = r.messages.map((m) => {
      if (m.role === 'tool') return { role: m.role, tool_name: m.name, content: m.content };
      if (m.role === 'assistant')
        return {
          role: m.role,
          content: m.content,
          thinking: this.thinking.get(m),
          tool_calls: m.calls?.map((c) => ({
            function: { name: c.name, arguments: JSON.parse(c.arguments) as unknown },
          })),
        };
      return m;
    });
    const res = replySchema.safeParse(
      await this.post(
        '/api/chat',
        {
          messages: [{ role: 'system', content: r.instructions }, ...messages],
          stream: false,
          format: r.format?.schema,
          tools: r.tools?.map((t) => ({ type: 'function', function: t })),
          options: { num_predict: tokens },
        },
        signal,
      ),
    );
    if (!res.success) throw new AppError('LLM_INCOMPLETE');
    const m = res.data.message;
    const reply: AssistantMessage = {
      role: 'assistant',
      content: m.content,
      calls: m.tool_calls?.map((c) => ({
        id: randomUUID(),
        name: c.function.name,
        arguments: JSON.stringify(c.function.arguments),
      })),
    };
    if (m.thinking) this.thinking.set(reply, m.thinking);
    return reply;
  }
}
