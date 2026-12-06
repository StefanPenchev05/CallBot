import type { AssistantMessage, Capabilities, LlmProvider, Request } from './llm.types.js';
import { AppError } from '../../utils/errors.js';

export abstract class Provider implements LlmProvider {
  constructor(
    readonly model: string,
    readonly timeout: number,
    readonly tokens: number,
  ) {}
  abstract capabilities(signal?: AbortSignal): Promise<Capabilities>;
  protected abstract complete(
    request: Request,
    signal: AbortSignal,
    tokens: number,
  ): Promise<AssistantMessage>;
  async generate(request: Request) {
    const timer = AbortSignal.timeout(this.timeout);
    const signal = request.signal ? AbortSignal.any([request.signal, timer]) : timer;
    try {
      signal.throwIfAborted();
      const caps = await this.capabilities(signal);
      if (request.tools?.length && !caps.tools) throw new AppError('LLM_TOOLS_UNSUPPORTED');
      if (request.format && !caps.structured) throw new AppError('LLM_SCHEMA_UNSUPPORTED');
      const reply = await this.complete(request, signal, request.maxTokens ?? this.tokens);
      if (!reply.content.trim() && !reply.calls?.length) throw new AppError('LLM_EMPTY');
      return reply;
    } catch (error) {
      if (signal.aborted)
        throw new AppError(
          signal.reason?.name === 'TimeoutError' ? 'LLM_TIMEOUT' : 'LLM_CANCELLED',
        );
      if (error instanceof AppError) throw error;
      if (error instanceof Error && error.name === 'APIConnectionTimeoutError')
        throw new AppError('LLM_TIMEOUT');
      const status =
        error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0;
      throw new AppError(
        status === 400 || status === 404 || status === 422
          ? 'LLM_MODEL_OR_REQUEST_UNSUPPORTED'
          : status === 429
            ? 'LLM_RATE_LIMITED'
            : status === 401 || status === 403
              ? 'LLM_ACCESS_DENIED'
              : 'LLM_UNAVAILABLE',
        status >= 400 && status <= 599 ? status : 502,
      );
    }
  }
}
