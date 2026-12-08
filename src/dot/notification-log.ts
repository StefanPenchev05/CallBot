import { createHash } from 'node:crypto';
import { logger } from '../utils/logger.js';
import { AppError } from '../utils/errors.js';

const networkCodes = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);
export function failureCode(error: unknown) {
  const err = error as { code?: unknown; response?: { error_code?: unknown } };
  const status = err?.response?.error_code;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599)
    return 'telegram_' + status;
  if (typeof err?.code === 'string' && networkCodes.has(err.code)) return err.code;
  if (
    error instanceof AppError &&
    /^(?:SPEECH_[A-Z_]+|INVALID_SPEECH_TEXT|INVALID_OPUS|INVALID_TELEGRAM_RECEIPT)$/.test(
      error.code,
    )
  )
    return error.code;
  return 'unclassified';
}
export function noticeLog(
  requestId: string,
  channel: string,
  stage: string,
  details: { ms?: number; bytes?: number; messageId?: number; failure?: string } = {},
) {
  const fields = {
    requestRef: createHash('sha256').update(requestId).digest('hex').slice(0, 20),
    channel,
    stage,
    ...details,
  };
  if (details.failure) logger.warn(fields, 'Proactive delivery');
  else logger.info(fields, 'Proactive delivery');
}
