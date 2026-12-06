import { z } from 'zod';
const optional = z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional());
const https = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.url({ protocol: /^https$/ }).optional(),
);
export const dotConfig = {
  ASSISTANT_MODE: z.enum(['dot', 'explicit-fallback']).default('dot'),
  ENABLE_DOT_MCP: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  DOT_MCP_LOCAL_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  DOT_MCP_RESOURCE: https,
  DOT_OAUTH_ISSUER: https,
  DOT_OAUTH_JWKS_URL: https,
  DOT_OAUTH_SUBJECT: optional,
  DOT_CALLBACK_ORIGIN: https,
};
