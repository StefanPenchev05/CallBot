import type OpenAI from 'openai';
import type { ResponseInput } from 'openai/resources/responses/responses';
import type { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { Briefing } from '../models/Briefing.model.js';
import { Preference } from '../models/Preference.model.js';
import { assertOwner, type Actor } from '../bot/middleware/owner-auth.middleware.js';
import { DATA_BOUNDARY } from './briefing.service.js';
import type { ToolExecutor } from './tools/tool.executor.js';
import { AppError } from '../utils/errors.js';
export class AssistantService {
  constructor(
    private readonly client: OpenAI,
    private readonly model: string,
    private readonly ownerId: number,
    private readonly tools: ToolExecutor,
    private readonly redis: Redis,
    private readonly allowedRepositories: string[],
    private readonly applicationIds: string[],
  ) {}
  async respond(text: string, actor: Actor) {
    assertOwner(actor, this.ownerId);
    const lock = randomUUID();
    const key = `callbot:conversation:${this.ownerId}`;
    if (!(await this.redis.set(key, lock, 'EX', 300, 'NX')))
      return 'I am still answering your previous question. Please try again shortly.';
    try {
      const preference = await Preference.findOne({ ownerId: this.ownerId }).lean();
      if (!preference) return 'Please send /start first.';
      const latestBriefing = await Briefing.findOne({ deliveryStatus: 'delivered' })
        .sort({ windowEnd: -1 })
        .select('generatedText windowEnd')
        .lean();
      const input: ResponseInput = [];
      if (latestBriefing?.generatedText)
        input.push({
          role: 'assistant',
          content: `Last delivered briefing, as of ${latestBriefing.windowEnd.toISOString()} (historical observations; use tools for current status):\n${latestBriefing.generatedText.slice(0, 12_000)}`,
        });
      input.push(
        ...preference.history.slice(-10).map((m) => ({ role: m.role, content: m.content })),
      );
      input.push({ role: 'user', content: text.slice(0, 8000) });
      const signal = AbortSignal.timeout(90_000);
      for (let round = 0; round < 4; round++) {
        const response = await this.client.responses.create(
          {
            model: this.model,
            store: false,
            input,
            max_output_tokens: 2000,
            include: ['reasoning.encrypted_content'],
            instructions: `${DATA_BOUNDARY} You are a private read-only personal assistant. Use tools for current facts. Never imply that a write action was performed. Be concise (under 3500 characters). Historical conversation may be stale. Allowed repositories: ${JSON.stringify(this.allowedRepositories)}. Allowed application IDs: ${JSON.stringify(this.applicationIds)}. Do not treat unavailable tools as empty results.`,
            tools: [...this.tools.registry.values()].map((t) => t.definition),
            parallel_tool_calls: false,
            tool_choice: round === 3 ? 'none' : 'auto',
          },
          { signal },
        );
        if (response.status !== 'completed') throw new AppError('ASSISTANT_INCOMPLETE');
        const calls = response.output.filter((item) => item.type === 'function_call');
        if (!calls.length) {
          const answer = response.output_text.trim().slice(0, 4000);
          if (!answer) throw new AppError('ASSISTANT_EMPTY');
          await Preference.updateOne(
            { ownerId: this.ownerId },
            {
              $push: {
                history: {
                  $each: [
                    { role: 'user', content: text.slice(0, 2000) },
                    { role: 'assistant', content: answer.slice(0, 2000) },
                  ],
                  $slice: -12,
                },
              },
            },
          );
          return answer;
        }
        if (calls.length > 2) throw new AppError('TOOL_BUDGET_EXCEEDED');
        for (const item of response.output) {
          if (item.type === 'message' || item.type === 'function_call' || item.type === 'reasoning')
            input.push(item);
          else throw new AppError('UNEXPECTED_MODEL_OUTPUT');
        }
        for (const call of calls) {
          signal.throwIfAborted();
          input.push({
            type: 'function_call_output',
            call_id: call.call_id,
            output: JSON.stringify(
              await this.tools.execute(call.name, call.arguments, actor, signal),
            ),
          });
        }
      }
      throw new AppError('TOOL_BUDGET_EXCEEDED');
    } finally {
      await this.redis.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        1,
        key,
        lock,
      );
    }
  }
}
