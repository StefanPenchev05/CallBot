import { withAbort } from '../utils/async.js';
import { lookup } from 'node:dns/promises';
import https from 'node:https';
import { createHmac } from 'node:crypto';
import { isPublicAddress } from '../integrations/monitoring/monitoring.service.js';
import { AppError } from '../utils/errors.js';
export type PostEvent = typeof postEvent;
export async function postEvent(
  url: URL,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
): Promise<{ status: number; body: string }> {
  const addresses = await withAbort(() => lookup(url.hostname, { all: true }), signal);
  const target = addresses[0];
  if (!target || addresses.some((a) => !isPublicAddress(a.address)))
    throw new AppError('DOT_DESTINATION_BLOCKED');
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        agent: false,
        signal,
        method: 'POST',
        headers,
        lookup: (_host, options, cb) => {
          if (typeof options === 'object' && options.all) cb(null, [target]);
          else cb(null, target.address, target.family);
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        let bytes = 0;
        res.on('data', (b: Buffer) => {
          bytes += b.length;
          if (bytes > 8192) res.destroy(new Error('oversize'));
          else parts.push(b);
        });
        res.on('error', reject);
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString() }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
export function signedHeaders(id: string, subscription: string, body: string, keys: string[]) {
  const time = String(Math.floor(Date.now() / 1000));
  return {
    'Content-Type': 'application/json',
    'webhook-id': id,
    'webhook-timestamp': time,
    'X-MCP-Subscription-Id': subscription,
    'webhook-signature': keys
      .map(
        (key) =>
          'v1,' +
          createHmac('sha256', Buffer.from(key.slice(6), 'base64'))
            .update(id + '.' + time + '.' + body)
            .digest('base64'),
      )
      .join(' '),
  };
}
