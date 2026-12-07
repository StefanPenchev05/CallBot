import ipaddr from 'ipaddr.js';
import { z } from 'zod';
const optional = z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional());
const https = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.url({ protocol: /^https$/ }).optional(),
);
// Match tunnel IDs accepted by OpenAI tunnel-client v0.0.22, including its optional prefix.
const tunnelPath = /^\/v1\/mcp\/tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/;
function isCanonicalResource(value: string) {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || value !== url.origin + url.pathname) return false;
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (ipaddr.isValid(host) && ipaddr.process(host).range() === 'loopback') return false;
  return url.pathname === '/mcp' || tunnelPath.test(url.pathname);
}
export const dotConfig = {
  ASSISTANT_MODE: z.enum(['dot', 'explicit-fallback']).default('dot'),
  ENABLE_DOT_MCP: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  DOT_MCP_TLS_DIR: optional,
  DOT_MCP_LOCAL_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  DOT_MCP_RESOURCE: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .refine(isCanonicalResource, 'Expected a canonical HTTPS MCP resource URI')
      .optional(),
  ),
  DOT_OAUTH_ISSUER: https,
  DOT_OAUTH_JWKS_URL: https,
  DOT_OAUTH_SUBJECT: optional,
  DOT_CALLBACK_ORIGIN: https,
};
