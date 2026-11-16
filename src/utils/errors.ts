import { z } from 'zod';
export class AppError extends Error {
  constructor(
    public readonly code: string,
    public readonly status = 500,
  ) {
    super(code);
    this.name = 'AppError';
  }
}
// Do not log SDK request objects, raw error messages, tokens, URLs or user content.
export function errorInfo(error: unknown): { name: string; code?: string; status?: number } {
  if (error instanceof z.ZodError)
    return {
      name: 'ValidationError',
      code: error.issues.map((issue) => issue.path.join('.')).join(','),
    };
  if (error instanceof AppError)
    return { name: error.name, code: error.code, status: error.status };
  const details =
    error && typeof error === 'object'
      ? (error as { status?: unknown; response?: { error_code?: unknown } })
      : undefined;
  const status = details?.status ?? details?.response?.error_code;
  return {
    name: error instanceof Error ? error.name : 'UnknownError',
    ...(typeof status === 'number' && status >= 100 && status <= 599 ? { status } : {}),
  };
}
