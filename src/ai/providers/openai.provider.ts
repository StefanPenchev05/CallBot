import type OpenAI from 'openai';
import type { ResponseInput } from 'openai/resources/responses/responses';
import type { AssistantMessage, Request } from './llm.types.js';
import { Provider } from './llm.provider.js';
import { AppError } from '../../utils/errors.js';

export class OpenAIProvider extends Provider {
  // Encrypted reasoning items belong to this in-flight Responses exchange only.
  private readonly replay = new WeakMap<AssistantMessage, ResponseInput>();
  constructor(
    private readonly client: OpenAI,
    model: string,
    timeout: number,
    tokens: number,
  ) {
    super(model, timeout, tokens);
  }
  protected async describe() {
    // The Models API has no capability flags. For custom deployment IDs and
    // newer families, negotiate the requested feature with Responses itself.
    if (
      /^(text-embedding|whisper|tts-|dall-e|gpt-image|gpt-realtime)|-(audio|transcribe|tts)(-|$)/.test(
        this.model,
      )
    )
      return { structured: false, tools: false };
    if (this.model === 'gpt-4o-2024-05-13') return { structured: false, tools: true };
    if (/^(gpt-4o(-mini)?|gpt-4\.1(-mini|-nano)?)(-20\d{2}-\d{2}-\d{2})?$/.test(this.model))
      return { structured: true, tools: true };
    return { structured: 'request' as const, tools: 'request' as const };
  }
  protected async complete(
    r: Request,
    signal: AbortSignal,
    tokens: number,
  ): Promise<AssistantMessage> {
    const input: ResponseInput = [];
    for (const m of r.messages) {
      if (m.role === 'tool')
        input.push({ type: 'function_call_output', call_id: m.id, output: m.content });
      else if (m.role === 'assistant' && m.calls?.length) {
        const saved = this.replay.get(m);
        if (saved) input.push(...saved);
        else {
          if (m.content) input.push({ role: m.role, content: m.content });
          for (const c of m.calls)
            input.push({
              type: 'function_call',
              name: c.name,
              arguments: c.arguments,
              call_id: c.id,
            });
        }
      } else input.push({ role: m.role, content: m.content });
    }
    const response = await this.client.responses.create(
      {
        model: this.model,
        store: false,
        instructions: r.instructions,
        input:
          r.format && r.messages.length === 1 && r.messages[0]?.role === 'user'
            ? r.messages[0].content
            : input,
        max_output_tokens: tokens,
        include: r.tools?.length ? ['reasoning.encrypted_content'] : undefined,
        ...(r.tools?.length
          ? {
              tools: r.tools.map((t) => ({ ...t, type: 'function' as const, strict: true })),
              parallel_tool_calls: false,
            }
          : {}),
        ...(r.format
          ? { text: { format: { ...r.format, type: 'json_schema' as const, strict: true } } }
          : {}),
      },
      { signal },
    );
    if (response.status !== 'completed') throw new AppError('LLM_INCOMPLETE');
    const calls = response.output
      .filter((i) => i.type === 'function_call')
      .map((c) => ({ id: c.call_id, name: c.name, arguments: c.arguments }));
    const reply: AssistantMessage = {
      role: 'assistant',
      content: response.output_text ?? '',
      calls,
    };
    if (calls.length)
      this.replay.set(
        reply,
        response.output.filter(
          (i) => i.type === 'message' || i.type === 'function_call' || i.type === 'reasoning',
        ),
      );
    return reply;
  }
}
