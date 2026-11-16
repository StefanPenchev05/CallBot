import type { GmailClient, GmailMessage, HistoryPage } from './gmail.client.js';
import { safeMessage } from './gmail.client.js';
import { Integration } from '../../models/Integration.model.js';
import { Event } from '../../models/Event.model.js';
import type { EventRepository } from '../../events/event.repository.js';
import { AppError } from '../../utils/errors.js';
export interface GmailSyncStore {
  cursor(): Promise<string | undefined>;
  persist(message: GmailMessage, isNew: boolean): Promise<void>;
  deleted(id: string): Promise<void>;
  commit(cursor: string): Promise<void>;
  fail(): Promise<void>;
}
export class MongoGmailSyncStore implements GmailSyncStore {
  constructor(private readonly events: Pick<EventRepository, 'ingest'>) {}
  async cursor() {
    return (await Integration.findOne({ key: 'gmail' }).lean())?.cursor;
  }
  async persist(message: GmailMessage, isNew: boolean) {
    const safe = safeMessage(message);
    if (isNew)
      await this.events.ingest({
        source: 'gmail',
        sourceEventId: message.id,
        type: 'gmail.message',
        title: safe.subject || '(no subject)',
        description: safe.snippet,
        occurredAt: new Date(safe.receivedAt),
        priority: message.labelIds.includes('IMPORTANT') ? 'high' : 'low',
        metadata: { threadId: message.threadId, unread: safe.unread, from: safe.from },
      });
    await Event.updateOne(
      { source: 'gmail', sourceEventId: message.id },
      { $set: { 'metadata.unread': safe.unread } },
    );
  }
  async deleted(id: string) {
    await Event.updateOne(
      { source: 'gmail', sourceEventId: id },
      { $set: { 'metadata.deleted': true, 'metadata.unread': false } },
    );
  }
  async commit(cursor: string) {
    await Integration.updateOne(
      { key: 'gmail' },
      {
        $set: {
          source: 'gmail',
          status: 'connected',
          cursor,
          lastSyncedAt: new Date(),
          lastAttemptAt: new Date(),
        },
        $unset: { errorCode: 1 },
      },
      { upsert: true },
    );
  }
  async fail() {
    await Integration.updateOne(
      { key: 'gmail' },
      {
        $set: {
          source: 'gmail',
          status: 'error',
          errorCode: 'GMAIL_SYNC_FAILED',
          lastAttemptAt: new Date(),
        },
      },
      { upsert: true },
    );
  }
}
export class GmailSync {
  constructor(
    private readonly client: Pick<GmailClient, 'profile' | 'list' | 'message' | 'history'>,
    private readonly store: GmailSyncStore,
    private readonly lookbackDays: number,
  ) {}
  private async persist(id: string, isNew: boolean) {
    try {
      await this.store.persist(await this.client.message(id), isNew);
    } catch (error) {
      if (error instanceof AppError && error.status === 404) await this.store.deleted(id);
      else throw error;
    }
  }
  private async full() {
    // Capture the baseline BEFORE listing. Arrivals during listing are replayed by the next history sync.
    const baseline = (await this.client.profile()).historyId;
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await this.client.list(`newer_than:${this.lookbackDays}d`, pageToken);
      for (const message of result.messages) await this.persist(message.id, true);
      pageToken = result.nextPageToken;
      if (!pageToken) {
        await this.store.commit(baseline);
        return;
      }
    }
    throw new AppError('GMAIL_PAGINATION_LIMIT');
  }
  private async partial(cursor: string) {
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      let result: HistoryPage;
      try {
        result = await this.client.history(cursor, pageToken);
      } catch (error) {
        if (error instanceof AppError && error.status === 404) {
          await this.full();
          return;
        }
        throw error;
      }
      const added = new Set(
        result.history.flatMap((h) => h.messagesAdded.map((m) => m.message.id)),
      );
      const labels = new Set(
        result.history.flatMap((h) =>
          [...h.labelsAdded, ...h.labelsRemoved].map((m) => m.message.id),
        ),
      );
      for (const id of added) await this.persist(id, true);
      for (const id of labels) if (!added.has(id)) await this.persist(id, false);
      for (const h of result.history)
        for (const m of h.messagesDeleted) await this.store.deleted(m.message.id);
      pageToken = result.nextPageToken;
      if (!pageToken) {
        await this.store.commit(result.historyId);
        return;
      }
    }
    throw new AppError('GMAIL_PAGINATION_LIMIT');
  }
  async run() {
    try {
      const cursor = await this.store.cursor();
      if (cursor) await this.partial(cursor);
      else await this.full();
    } catch (error) {
      await this.store.fail();
      throw error;
    }
  }
}
