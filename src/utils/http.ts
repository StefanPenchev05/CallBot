import { AppError } from './errors.js';
export async function readJson(response: Response, maxBytes = 4_000_000): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new AppError('UPSTREAM_HTTP_ERROR', response.status);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new AppError('EMPTY_UPSTREAM_RESPONSE');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > maxBytes) throw new AppError('UPSTREAM_RESPONSE_TOO_LARGE');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } finally {
    await reader.cancel();
  }
}
