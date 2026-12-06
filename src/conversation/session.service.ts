import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { Preference } from '../models/Preference.model.js';
import { Conversation } from '../models/Conversation.model.js';
import { append } from './message.repository.js';
import { assertOwner, type Actor } from '../bot/middleware/owner-auth.middleware.js';
import type { Env } from '../config/env.js';
export type Command = 'session' | 'new' | 'end';
export class SessionService {
  constructor(
    readonly env: Env,
    private readonly redis: Redis,
  ) {}
  private get activeFilter() {
    return { ownerId: this.env.TELEGRAM_OWNER_ID, channel: 'telegram', status: 'active' as const };
  }
  active() {
    return Conversation.findOne(this.activeFilter).lean();
  }
  resume() {
    return Conversation.findOneAndUpdate(
      this.activeFilter,
      { $setOnInsert: this.activeFilter },
      { upsert: true, returnDocument: 'after' },
    ).lean();
  }
  // Journal the exact session IDs first. Recovery can replay either half of /new after a crash.
  private async recover(ownerId: number) {
    const pref = await Preference.findOne({ ownerId }).lean();
    const op = pref?.pendingSession;
    if (op) {
      if (op.previous)
        await Conversation.updateOne(
          { _id: op.previous, ownerId, status: 'active' },
          { $set: { status: 'closed' }, $currentDate: { endedAt: true, lastActivityAt: true } },
        );
      if (op.next)
        await Conversation.updateOne(
          { _id: op.next, ownerId },
          { $setOnInsert: this.activeFilter },
          { upsert: true },
        );
      await Preference.updateOne(
        { ownerId, 'pendingSession.messageId': op.messageId },
        { $set: { lastSessionCommand: op.messageId }, $unset: { pendingSession: 1 } },
      );
    }
    return pref;
  }
  async locked(actor: Actor, run: (signal: AbortSignal) => Promise<string>) {
    const ownerId = this.env.TELEGRAM_OWNER_ID;
    assertOwner(actor, ownerId);
    const token = randomUUID(),
      key = 'callbot:conversation:' + ownerId;
    const signal = AbortSignal.timeout(this.env.LLM_TIMEOUT_MS);
    if (!(await this.redis.set(key, token, 'PX', this.env.LLM_TIMEOUT_MS + 120000, 'NX')))
      return 'Chief is handling your previous request. Please try again shortly.';
    try {
      const pref = await this.recover(ownerId);
      if (!pref) return 'Please send /start first.';
      if (!pref.historyMigrated) {
        if (pref.history?.length) {
          const session = await this.resume();
          for (const [i, m] of pref.history.entries()) {
            signal.throwIfAborted();
            await append(
              { ownerId, conversationId: session._id },
              m.role,
              m.content,
              'legacy:' + pref._id + ':' + i,
              this.env.MESSAGE_RETENTION_DAYS,
            );
          }
        }
        await Preference.updateOne({ ownerId }, { $set: { historyMigrated: true } });
      }
      signal.throwIfAborted();
      return await run(signal);
    } finally {
      await this.redis.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        1,
        key,
        token,
      );
    }
  }
  command(command: Command, actor: Actor, messageId: number) {
    return this.locked(actor, async () => {
      const ownerId = this.env.TELEGRAM_OWNER_ID;
      const current = await this.active();
      if (command === 'session')
        return current
          ? 'Active session ' + current._id + ' since ' + current.startedAt.toISOString()
          : 'No active session.';
      const result = await Preference.updateOne(
        {
          ownerId,
          $or: [
            { lastSessionCommand: { $exists: false } },
            { lastSessionCommand: { $lt: messageId } },
          ],
        },
        {
          $set: {
            pendingSession: {
              messageId,
              previous: current?._id,
              next: command === 'new' ? randomUUID() : undefined,
            },
          },
        },
      );
      if (!result.modifiedCount) return 'Session command already handled.';
      await this.recover(ownerId);
      return command === 'new' ? 'Started a fresh session.' : 'Session closed.';
    });
  }
}
