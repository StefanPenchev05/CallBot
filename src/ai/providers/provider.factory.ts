import OpenAI from 'openai';
import type { Env } from '../../config/env.js';
import { createOpenAI } from '../openai.client.js';
import { OpenAIProvider } from './openai.provider.js';
import { GroqProvider } from './groq.provider.js';
import { LocalProvider } from './local.provider.js';
import type { LlmProvider } from './llm.types.js';
export function createProvider(env: Env): LlmProvider {
  const limits = [env.LLM_TIMEOUT_MS, env.LLM_MAX_OUTPUT_TOKENS] as const;
  switch (env.LLM_PROVIDER) {
    case 'openai':
      return new OpenAIProvider(createOpenAI(env), env.OPENAI_MODEL!, ...limits);
    case 'groq':
      return new GroqProvider(
        new OpenAI({
          apiKey: env.GROQ_API_KEY,
          baseURL: 'https://api.groq.com/openai/v1',
          maxRetries: 0,
          logLevel: 'off',
        }),
        env.GROQ_MODEL!,
        ...limits,
      );
    case 'local':
      return new LocalProvider(env.LOCAL_LLM_BASE_URL, env.LOCAL_LLM_MODEL!, ...limits);
  }
}
