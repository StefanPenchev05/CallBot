import { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { Integration } from '../../models/Integration.model.js';
import { decrypt } from '../../utils/encryption.js';
import { AppError } from '../../utils/errors.js';
import { mapBounded } from '../../utils/async.js';
import { readJson } from '../../utils/http.js';
export const messageSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  snippet: z.string().default(''),
  labelIds: z.array(z.string()).default([]),
  internalDate: z.string(),
  payload: z
    .object({ headers: z.array(z.object({ name: z.string(), value: z.string() })).default([]) })
    .optional(),
});
export type GmailMessage = z.infer<typeof messageSchema>;
const idsSchema = z.object({
  messages: z.array(z.object({ id: z.string() })).default([]),
  nextPageToken: z.string().optional(),
});
export const historySchema = z.object({
  historyId: z.string(),
  nextPageToken: z.string().optional(),
  history: z
    .array(
      z.object({
        messagesAdded: z.array(z.object({ message: z.object({ id: z.string() }) })).default([]),
        labelsAdded: z.array(z.object({ message: z.object({ id: z.string() }) })).default([]),
        labelsRemoved: z.array(z.object({ message: z.object({ id: z.string() }) })).default([]),
        messagesDeleted: z.array(z.object({ message: z.object({ id: z.string() }) })).default([]),
      }),
    )
    .default([]),
});
export type HistoryPage = z.infer<typeof historySchema>;
export function newOAuthClient(env: Env) {
  return new OAuth2Client({
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    redirectUri: env.GOOGLE_REDIRECT_URI,
    transporterOptions: { timeout: 15_000, retry: false },
  });
}
export class GmailClient {
  constructor(
    private readonly auth: OAuth2Client,
    private readonly fetcher = fetch,
  ) {}
  private async get(path: string, query: Record<string, string> = {}) {
    const { token } = await this.auth.getAccessToken();
    if (!token) throw new AppError('GMAIL_NOT_AUTHORIZED');
    const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`);
    url.search = new URLSearchParams(query).toString();
    return readJson(
      await this.fetcher(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      }),
    );
  }
  async profile() {
    return z
      .object({ emailAddress: z.email(), historyId: z.string() })
      .parse(await this.get('profile'));
  }
  async list(query: string, pageToken?: string, limit = 100) {
    return idsSchema.parse(
      await this.get('messages', {
        q: query,
        maxResults: String(limit),
        ...(pageToken ? { pageToken } : {}),
      }),
    );
  }
  async message(id: string) {
    return messageSchema.parse(
      await this.get(`messages/${encodeURIComponent(id)}`, {
        format: 'metadata',
        fields: 'id,threadId,snippet,labelIds,internalDate,payload/headers',
      }),
    );
  }
  async thread(id: string) {
    const thread = z.object({ messages: z.array(messageSchema).default([]) }).parse(
      await this.get(`threads/${encodeURIComponent(id)}`, {
        format: 'metadata',
        fields: 'messages(id,threadId,snippet,labelIds,internalDate,payload/headers)',
      }),
    );
    return thread.messages.slice(-20).map(safeMessage);
  }
  async history(cursor: string, pageToken?: string) {
    return historySchema.parse(
      await this.get('history', {
        startHistoryId: cursor,
        maxResults: '100',
        ...(pageToken ? { pageToken } : {}),
      }),
    );
  }
  async recent(limit: number, unreadOnly: boolean) {
    const list = await this.list(unreadOnly ? 'is:unread' : 'newer_than:7d', undefined, limit);
    const messages = await mapBounded(list.messages, 4, async ({ id }) =>
      safeMessage(await this.message(id)),
    );
    return { messages, hasMore: Boolean(list.nextPageToken), unreadOnly };
  }
}
export function safeMessage(m: GmailMessage) {
  const header = (key: string) =>
    (m.payload?.headers.find((h) => h.name.toLowerCase() === key)?.value ?? '').slice(0, 300);
  return {
    id: m.id,
    threadId: m.threadId,
    subject: header('subject'),
    from: header('from'),
    snippet: m.snippet.slice(0, 1500),
    unread: m.labelIds.includes('UNREAD'),
    receivedAt: new Date(Number(m.internalDate)).toISOString(),
  };
}
export async function authorizedGmail(env: Env) {
  if (!env.ENABLE_GMAIL) throw new AppError('GMAIL_DISABLED');
  const record = await Integration.findOne({ key: 'gmail' }).select('+encryptedCredentials').lean();
  if (
    !record?.encryptedCredentials ||
    record.accountId?.toLowerCase() !== env.GMAIL_ACCOUNT_EMAIL?.toLowerCase()
  )
    throw new AppError('GMAIL_NOT_AUTHORIZED');
  const auth = newOAuthClient(env);
  auth.setCredentials({ refresh_token: decrypt(record.encryptedCredentials, env.ENCRYPTION_KEY!) });
  return new GmailClient(auth);
}
