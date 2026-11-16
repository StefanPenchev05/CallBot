// Test-only transport replacement. Production code never imports this module.
import { Telegram } from 'telegraf';
const endpoint = process.env.CALLBOT_TEST_TRANSPORT;
if (process.env.NODE_ENV !== 'test' || !endpoint || !/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint))
  throw new Error('Test transport requires an explicit loopback server');
const nativeFetch = globalThis.fetch;
Telegram.prototype.callApi = async function (method, payload, options) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (options?.signal?.aborted) abort();
  options?.signal?.addEventListener('abort', abort);
  try {
    const response = await nativeFetch(`${endpoint}/telegram/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error('Synthetic Telegram transport failure');
    return await response.json();
  } finally {
    options?.signal?.removeEventListener('abort', abort);
  }
};
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== 'https://api.openai.com/v1/responses')
    throw new Error('Unexpected outbound request blocked by test transport');
  // Explicitly exclude authorization headers even though the test credentials are synthetic.
  return nativeFetch(`${endpoint}/openai/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: init?.body,
    signal: init?.signal,
  });
};
