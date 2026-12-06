import type OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { Provider } from './llm.provider.js';
import type { Request, AssistantMessage } from './llm.types.js';
import { AppError } from '../../utils/errors.js';
export class GroqProvider extends Provider {
  constructor(
    private readonly client: OpenAI,
    model: string,
    timeout: number,
    tokens: number,
  ) {
    super(model, timeout, tokens);
  }
  protected async describe() {
    const structured = [
      'openai/gpt-oss-20b',
      'openai/gpt-oss-120b',
      'qwen/qwen3.8-27b',
      'meta-models/muse-spark-open',
    ].includes(this.model);
    return {
      structured,
      tools:
        structured ||
        [
          'llama-3.3-70b-versatile',
          'llama-3.1-8b-instant',
          'openai/gpt-oss-safeguard-20b',
          'minimaxai/minimax-m2.7',
        ].includes(this.model),
    };
  }
  protected async complete(
    r: Request,
    signal: AbortSignal,
    tokens: number,
  ): Promise<AssistantMessage> {
    if (r.tools?.length && r.format) throw new AppError('LLM_COMBINED_CAPABILITIES_UNSUPPORTED');
    const messages: ChatCompletionMessageParam[] = [{ role: 'system', content: r.instructions }];
    for (const m of r.messages) {
      if (m.role === 'tool')
        messages.push({ role: 'tool', tool_call_id: m.id, content: m.content });
      else if (m.role === 'assistant' && m.calls?.length)
        messages.push({
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.calls.map((c) => ({
            type: 'function',
            id: c.id,
            function: { name: c.name, arguments: c.arguments },
          })),
        });
      else messages.push({ role: m.role, content: m.content });
    }
    const res = await this.client.chat.completions.create(
      {
        model: this.model,
        messages,
        max_completion_tokens: tokens,
        tools: r.tools?.map((t) => ({ type: 'function', function: t })),
        response_format: r.format
          ? { type: 'json_schema', json_schema: { ...r.format, strict: true } }
          : undefined,
      },
      { signal },
    );
    const choice = res.choices[0];
    if (!choice || !['stop', 'tool_calls'].includes(choice.finish_reason))
      throw new AppError('LLM_INCOMPLETE');
    return {
      role: 'assistant',
      content: choice.message.content ?? '',
      calls: choice.message.tool_calls?.map((c) => {
        if (c.type !== 'function') throw new AppError('LLM_INVALID_TOOL_CALL');
        return { id: c.id, ...c.function };
      }),
    };
  }
}
