import OpenAI from 'openai';
import type { Env } from '../config/env.js';
export function createOpenAI(env: Env) {
  return new OpenAI({ apiKey: env.OPENAI_API_KEY, timeout: 60_000, maxRetries: 1, logLevel: 'off' });
}
