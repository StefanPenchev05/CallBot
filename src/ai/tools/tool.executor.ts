import type { ToolCall } from '../providers/llm.types.js';
import { z } from 'zod';
import type { Actor } from '../../bot/middleware/owner-auth.middleware.js';
import { assertOwner } from '../../bot/middleware/owner-auth.middleware.js';
import { AppError, errorInfo } from '../../utils/errors.js';
import { withAbort } from '../../utils/async.js';
import { logger } from '../../utils/logger.js';
import type { RegisteredTool } from './tool.registry.js';
export class ToolExecutor {
  constructor(
    readonly registry: Map<string, RegisteredTool>,
    private readonly ownerId: number,
  ) {}
  executeCall(call: ToolCall, actor: Actor, signal: AbortSignal) {
    return this.execute(call.name, call.arguments, actor, signal);
  }
  async execute(name: string, args: string, actor: Actor, signal?: AbortSignal) {
    assertOwner(actor, this.ownerId);
    const tool = this.registry.get(name);
    if (!tool) return { status: 'error', code: 'TOOL_NOT_ALLOWED' };
    try {
      if (args.length > 8000) throw new AppError('INVALID_TOOL_INPUT');
      const data = await withAbort(() => tool.execute(JSON.parse(args) as unknown, actor), signal);
      const serialized = JSON.stringify(data);
      return serialized.length > 24_000
        ? { status: 'ok', truncated: true, excerpt: serialized.slice(0, 24_000) }
        : { status: 'ok', data };
    } catch (error) {
      logger.warn({ tool: name, error: errorInfo(error) }, 'Read-only tool failed');
      return {
        status: 'unknown',
        code:
          error instanceof z.ZodError || error instanceof SyntaxError
            ? 'INVALID_TOOL_INPUT'
            : error instanceof AppError &&
                [
                  'REPOSITORY_NOT_ALLOWED',
                  'APPLICATION_NOT_ALLOWED',
                  'INVALID_TOOL_INPUT',
                ].includes(error.code)
              ? error.code
              : 'SOURCE_UNAVAILABLE',
      };
    }
  }
}
