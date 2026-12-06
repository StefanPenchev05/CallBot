import type { AssistantMessage, Capabilities, LlmProvider, Request } from './llm.types.js';
import { AppError } from '../../utils/errors.js';

function providerError(error: unknown, signal: AbortSignal) {
  if (signal.aborted)
    return new AppError(signal.reason?.name === 'TimeoutError' ? 'LLM_TIMEOUT' : 'LLM_CANCELLED');
  if (error instanceof AppError) return error;
  if (error instanceof Error && error.name === 'APIConnectionTimeoutError')
    return new AppError('LLM_TIMEOUT');
  const status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0;
  return new AppError(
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

export abstract class Provider implements LlmProvider {
  constructor(
    readonly model: string,
    readonly timeout: number,
    readonly tokens: number,
  ) {}
  protected abstract describe(signal: AbortSignal): Promise<Capabilities>;
  async capabilities(cancellation?: AbortSignal): Promise<Capabilities> {
    const timeout = AbortSignal.timeout(this.timeout);
    const signal = cancellation ? AbortSignal.any([cancellation, timeout]) : timeout;
    try {
      signal.throwIfAborted();
      return await this.describe(signal);
    } catch (error) {
      throw providerError(error, signal);
    }
  }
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
      const caps = await this.describe(signal);
      if (request.tools?.length && !caps.tools) throw new AppError('LLM_TOOLS_UNSUPPORTED');
      if (request.format && !caps.structured) throw new AppError('LLM_SCHEMA_UNSUPPORTED');
      const reply = await this.complete(request, signal, request.maxTokens ?? this.tokens);
      if (!reply.content.trim() && !reply.calls?.length) throw new AppError('LLM_EMPTY');
      return reply;
    } catch (error) {
      throw providerError(error, signal);
    }
  }
}
