// Test-only transport replacement. Production code never imports this module.
import { Telegram } from 'telegraf';
const endpoint = process.env.CALLBOT_TEST_TRANSPORT;
if (
  (process.env.NODE_ENV !== 'test' &&
    !(
      process.env.NODE_ENV === 'production' &&
      process.env.TELEGRAM_BOT_TOKEN === '999:fixture-token' &&
      process.env.DOTENV_CONFIG_PATH === '/dev/null'
    )) ||
  !endpoint ||
  !/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint)
)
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
    if (!response.ok)
      throw Object.assign(new Error('Synthetic Telegram transport failure'), {
        status: response.status,
      });
    return await response.json();
  } finally {
    options?.signal?.removeEventListener('abort', abort);
  }
};
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const target = new URL(url);
  let path: string;
  let method: string;
  if (
    target.origin === 'https://api.openai.com' &&
    ['/v1/responses', '/v1/audio/speech'].includes(target.pathname)
  ) {
    path = `/openai${target.pathname.slice(3)}`;
    method = 'POST';
  } else if (
    target.origin === 'https://api.github.com' &&
    target.pathname.startsWith('/repos/owner/repo/')
  ) {
    path = `/github${target.pathname}${target.search}`;
    method = 'GET';
  } else throw new Error('Unexpected outbound request blocked by test transport');
  // Exclude authorization headers even though all test credentials are synthetic.
  return nativeFetch(`${endpoint}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(method === 'POST' ? { body: init?.body } : {}),
    signal: init?.signal,
  });
};
