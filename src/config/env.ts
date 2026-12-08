import { voiceFields } from '../voice/config.js';
import {dotConfig} from '../dot/config.js';
import { z } from 'zod';

const optional = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const csv = z
  .string()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean),
  );
function callbackUrl(value: string | undefined, path: string, local: boolean) {
  try {
    const url = new URL(value ?? '');
    const transport =
      url.protocol === 'https:' ||
      (local &&
        url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
    return (
      transport &&
      url.pathname === path &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}
export const applicationSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,64}$/),
    name: z.string().min(1).max(100),
    url: z.url().refine((value) => {
      const url = new URL(value);
      return (
        ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash
      );
    }, 'Expected an HTTP(S) URL without credentials or a fragment'),
    timeoutMs: z.number().int().min(100).max(30_000).default(5000),
    expectedStatus: z.number().int().min(100).max(599).default(200),
    enabled: z.boolean().default(true),
    allowPrivateNetwork: z.boolean().default(false),
  })
  .strict();
export type MonitoredApplication = z.infer<typeof applicationSchema>;

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    MONGODB_URI: z.string().regex(/^mongodb(\+srv)?:\/\//),
    REDIS_URL: z.url().refine((v) => /^rediss?:/.test(v)),
    QUEUE_PREFIX: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,80}$/)
      .default('bull'),
    TELEGRAM_BOT_TOKEN: z.string().min(1),
    TELEGRAM_OWNER_ID: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    TELEGRAM_MODE: z.enum(['polling', 'webhook']).default('polling'),
    TELEGRAM_WEBHOOK_URL: optional,
    TELEGRAM_WEBHOOK_SECRET: optional,
    ...dotConfig,
    REMINDERS_DEVICE_FILE: optional,
    REMINDERS_FRESH_MINUTES: z.coerce.number().int().min(1).max(10080).default(60),
    REMINDERS_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(7),
    LLM_PROVIDER: z.enum(['openai', 'groq', 'local']).default('openai'),
    OPENAI_API_KEY: optional,
    OPENAI_MODEL: optional,
    GROQ_API_KEY: optional,
    GROQ_MODEL: optional,
    LOCAL_LLM_BASE_URL: z
      .url({ protocol: /^https?$/ })
      .refine((value) => {
        const url = URL.parse(value);
        return url && !url.username && !url.password && !url.search && !url.hash;
      }, 'Expected an HTTP(S) endpoint without credentials, query or fragment')
      .default('http://localhost:11434'),
    LOCAL_LLM_MODEL: optional,
    LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(90000),
    LLM_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(1).max(32000).default(2000),
    LLM_BRIEFING_OUTPUT_TOKENS: z.coerce.number().int().min(1).max(32000).default(6000),
    LLM_MAX_TOOL_ROUNDS: z.coerce.number().int().min(1).max(8).default(4),
    MEMORY_CONTEXT_CHARS: z.coerce.number().int().min(16000).max(128000).default(32000),
    MESSAGE_RETENTION_DAYS: z.coerce.number().int().min(0).max(3650).default(0),
    OPENAI_TTS_MODEL: optional,
    OPENAI_TTS_VOICE: optional,
    ...voiceFields,
    ENABLE_VOICE_BRIEFINGS: bool.default(false),
    ENABLE_ICLOUD: bool.default(false),
    ICLOUD_EMAIL: optional,
    ICLOUD_APP_PASSWORD: optional,
    ICLOUD_ARCHIVE_FOLDER: z.string().min(1).default('Archive'),
    PRIORITY_CONTACT_EMAILS: csv.pipe(z.array(z.email().toLowerCase())),
    ENABLE_WHATSAPP: bool.default(false),
    BOSS_WHATSAPP_IDS: csv.pipe(z.array(z.string().regex(/^\d+@(s\.whatsapp\.net|lid)$/))),
    GITHUB_PROJECT_IDS: csv.pipe(z.array(z.string().regex(/^[A-Za-z0-9_-]+$/)).max(20)),
    GITHUB_USERNAME: optional,
    WAKE_UP_TIME: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z
        .string()
        .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
        .optional(),
    ),
    VOICE_PROVIDER: z.enum(['openai', 'edge']).default('openai'),
    EDGE_TTS_VOICE: optional,
    WHISPER_MODEL: z.string().min(1).default('base'),
    VOICE_PYTHON: z.string().min(1).default('python3'),
    ENABLE_GMAIL: bool.optional(),
    GOOGLE_CLIENT_ID: optional,
    GOOGLE_CLIENT_SECRET: optional,
    GOOGLE_REDIRECT_URI: optional,
    GMAIL_ACCOUNT_EMAIL: optional,
    GMAIL_INITIAL_LOOKBACK_DAYS: z.coerce.number().int().min(1).max(90).default(7),
    ENABLE_GITHUB: bool.optional(),
    GITHUB_TOKEN: optional,
    GITHUB_WEBHOOK_SECRET: optional,
    GITHUB_REPOSITORIES: z
      .string()
      .default('')
      .transform((v) =>
        v
          .split(',')
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean),
      )
      .pipe(z.array(z.string().regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/)).max(20)),
    ENCRYPTION_KEY: optional,
    BRIEFING_INTERVAL_HOURS: z.coerce.number().positive().max(168).default(8),
    USER_TIMEZONE: z
      .string()
      .default('Europe/Luxembourg')
      .refine((v) => {
        try {
          new Intl.DateTimeFormat('en', { timeZone: v });
          return true;
        } catch {
          return false;
        }
      }, 'Invalid IANA timezone'),
    SYNC_INTERVAL_MINUTES: z.coerce.number().min(1).max(1440).default(5),
    MONITOR_INTERVAL_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
    MONITORED_APPLICATIONS: z
      .string()
      .default('[]')
      .transform((v, ctx) => {
        try {
          return JSON.parse(v) as unknown;
        } catch {
          ctx.addIssue({ code: 'custom', message: 'Invalid applications JSON' });
          return z.NEVER;
        }
      })
      .pipe(z.array(applicationSchema).max(30))
      .refine(
        (apps) => new Set(apps.map((a) => a.id)).size === apps.length,
        'Duplicate application IDs',
      ),
    EVENT_RETENTION_DAYS: z.coerce.number().int().min(7).max(365).default(90),
    ENABLE_MOCK_EVENTS: bool.default(false),
  })
  .superRefine((env, ctx) => {
    const requireFields = (fields: (keyof typeof env)[]) => {
      for (const key of fields)
        if (!env[key])
          ctx.addIssue({ code: 'custom', path: [key], message: 'Required for enabled feature' });
    };
    if(env.ASSISTANT_MODE==='explicit-fallback'){
    if (env.LLM_PROVIDER === 'openai') requireFields(['OPENAI_API_KEY', 'OPENAI_MODEL']);
    if (env.LLM_PROVIDER === 'groq') requireFields(['GROQ_API_KEY', 'GROQ_MODEL']);
    if (env.LLM_PROVIDER === 'local') requireFields(['LOCAL_LLM_MODEL']);
    }
    if (env.DOT_MCP_TLS_DIR && (!env.ENABLE_DOT_MCP || !env.DOT_MCP_LOCAL_PORT))
      ctx.addIssue({code:'custom',path:['DOT_MCP_TLS_DIR'],message:'Private TLS requires a dedicated MCP listener'});
    if(env.ENABLE_DOT_MCP){
      requireFields(['DOT_MCP_RESOURCE','DOT_OAUTH_ISSUER','DOT_OAUTH_JWKS_URL','DOT_OAUTH_SUBJECT','ENCRYPTION_KEY']);
      if(env.DOT_CALLBACK_ORIGIN && new URL(env.DOT_CALLBACK_ORIGIN).origin!==env.DOT_CALLBACK_ORIGIN)ctx.addIssue({code:'custom',path:['DOT_CALLBACK_ORIGIN'],message:'Expected an exact HTTPS origin'});
      if(!/^[a-f0-9]{64}$/i.test(env.ENCRYPTION_KEY??''))ctx.addIssue({code:'custom',path:['ENCRYPTION_KEY'],message:'32-byte hex key required'});
    }
    const tts = env.TTS_PROVIDER ?? env.VOICE_PROVIDER;
    const voiceIssue = (key: string) =>
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: 'Invalid speech privacy or fallback configuration',
      });
    if (env.ENABLE_VOICE_INPUT) {
      const ids = [env.STT_PROVIDER, env.STT_FALLBACK_PROVIDER];
      if (ids.includes('whisper-local')) requireFields(['WHISPER_MODEL_PATH']);
      if (ids.includes('groq')) requireFields(['GROQ_STT_API_KEY']);
      if (
        (env.SPEECH_LOCAL_ONLY && ids.includes('groq')) ||
        env.STT_FALLBACK_PROVIDER === env.STT_PROVIDER ||
        (env.STT_FALLBACK_PROVIDER === 'groq' && !env.ALLOW_CLOUD_AUDIO_FALLBACK)
      )
        voiceIssue('STT_PROVIDER');
    }
    const replies =
      env.ENABLE_VOICE_REPLIES ??
      (env.ENABLE_VOICE_INPUT || env.VOICE_REPLY_MODE === 'always_voice');
    if (!replies && env.VOICE_REPLY_MODE === 'always_voice') voiceIssue('VOICE_REPLY_MODE');
    if (env.ENABLE_VOICE_BRIEFINGS || replies) {
      const ids = [tts, env.TTS_FALLBACK_PROVIDER];
      if (ids.includes('edge')) requireFields(['EDGE_TTS_VOICE']);
      if (ids.includes('kokoro')) requireFields(['KOKORO_MODEL_DIR']);
      if (ids.includes('piper')) requireFields(['PIPER_MODEL_PATH']);
      if (ids.includes('openai'))
        requireFields(['OPENAI_API_KEY', 'OPENAI_TTS_MODEL', 'OPENAI_TTS_VOICE']);
      if (
        (env.SPEECH_LOCAL_ONLY && ids.some((id) => id === 'edge' || id === 'openai')) ||
        env.TTS_FALLBACK_PROVIDER === tts ||
        (env.TTS_FALLBACK_PROVIDER &&
          ['edge', 'openai'].includes(env.TTS_FALLBACK_PROVIDER) &&
          !env.ALLOW_CLOUD_TEXT_FALLBACK)
      )
        voiceIssue('TTS_PROVIDER');
    }
    if (env.ENABLE_ICLOUD) {
      requireFields(['ICLOUD_EMAIL', 'ICLOUD_APP_PASSWORD']);
      if (!z.email().safeParse(env.ICLOUD_EMAIL).success)
        ctx.addIssue({
          code: 'custom',
          path: ['ICLOUD_EMAIL'],
          message: 'Expected mailbox address',
        });
    }
    if (env.ENABLE_WHATSAPP && !/^[a-fA-F0-9]{64}$/.test(env.ENCRYPTION_KEY ?? ''))
      ctx.addIssue({
        code: 'custom',
        path: ['ENCRYPTION_KEY'],
        message: 'Expected 32-byte hex key for session encryption',
      });
    if (env.TELEGRAM_MODE === 'webhook') {
      requireFields(['TELEGRAM_WEBHOOK_URL', 'TELEGRAM_WEBHOOK_SECRET']);
      if (!callbackUrl(env.TELEGRAM_WEBHOOK_URL, '/webhooks/telegram', false))
        ctx.addIssue({
          code: 'custom',
          path: ['TELEGRAM_WEBHOOK_URL'],
          message: 'Expected HTTPS URL ending in /webhooks/telegram',
        });
      if (!/^[A-Za-z0-9_-]{32,256}$/.test(env.TELEGRAM_WEBHOOK_SECRET ?? ''))
        ctx.addIssue({
          code: 'custom',
          path: ['TELEGRAM_WEBHOOK_SECRET'],
          message: 'Use 32–256 URL-safe characters',
        });
    }
    if (env.NODE_ENV === 'production' && env.TELEGRAM_MODE !== 'webhook')
      ctx.addIssue({
        code: 'custom',
        path: ['TELEGRAM_MODE'],
        message: 'Production requires webhook mode',
      });
    const gmail =
      env.ENABLE_GMAIL ??
      Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REDIRECT_URI);
    if (gmail) {
      requireFields([
        'GOOGLE_CLIENT_ID',
        'GOOGLE_CLIENT_SECRET',
        'GOOGLE_REDIRECT_URI',
        'GMAIL_ACCOUNT_EMAIL',
        'ENCRYPTION_KEY',
      ]);
      if (!/^[a-fA-F0-9]{64}$/.test(env.ENCRYPTION_KEY ?? ''))
        ctx.addIssue({
          code: 'custom',
          path: ['ENCRYPTION_KEY'],
          message: 'Expected 32-byte hex key',
        });
      if (!z.email().safeParse(env.GMAIL_ACCOUNT_EMAIL).success)
        ctx.addIssue({
          code: 'custom',
          path: ['GMAIL_ACCOUNT_EMAIL'],
          message: 'Expected allowed account email',
        });
      if (
        !callbackUrl(
          env.GOOGLE_REDIRECT_URI,
          '/oauth/google/callback',
          env.NODE_ENV !== 'production',
        )
      )
        ctx.addIssue({
          code: 'custom',
          path: ['GOOGLE_REDIRECT_URI'],
          message: 'Expected callback URL',
        });
    }
    if (env.ENABLE_GITHUB ?? Boolean(env.GITHUB_TOKEN)) {
      requireFields(['GITHUB_TOKEN']);
      if (!env.GITHUB_REPOSITORIES.length)
        ctx.addIssue({
          code: 'custom',
          path: ['GITHUB_REPOSITORIES'],
          message: 'Repository allowlist required',
        });
    }
  });

export function parseEnv(input: NodeJS.ProcessEnv) {
  const env = schema.parse(input);
  return {
    ...env,
    ENABLE_VOICE_REPLIES:
      env.ENABLE_VOICE_REPLIES ??
      (env.ENABLE_VOICE_INPUT || env.VOICE_REPLY_MODE === 'always_voice'),
    ENABLE_GMAIL:
      env.ENABLE_GMAIL ??
      Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REDIRECT_URI),
    ENABLE_GITHUB: env.ENABLE_GITHUB ?? Boolean(env.GITHUB_TOKEN),
  };
}
export type Env = ReturnType<typeof parseEnv>;
