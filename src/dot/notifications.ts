import { createHash, randomUUID } from 'node:crypto';
import { Schema, model, type InferSchemaType, type Types } from 'mongoose';
import { z } from 'zod';
import type { Env } from '../config/env.js';
import { Preference } from '../models/Preference.model.js';
import { Conversation } from '../models/Conversation.model.js';
import { failureCode, noticeLog } from './notification-log.js';
import type { SpeechStage } from '../voice/speech.js';
import { normalizeSpeech } from '../voice/normalize.js';
import { AppError } from '../utils/errors.js';

const priorities = ['low', 'normal', 'high', 'urgent'] as const;
const modes = ['text', 'voice', 'both'] as const;
export const notificationInput = z
  .object({
    requestId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,80}$/)
      .refine((v) => !v.startsWith('late_')),
    source: z.enum(['email', 'github', 'whatsapp', 'calendar', 'reminders', 'general']),
    title: z.string().trim().min(1).max(120),
    message: z.string().trim().min(1).max(3000),
    priority: z.enum(priorities).default('normal'),
    deliveryMode: z.enum(modes).optional(),
    relatedEventId: z.string().trim().min(1).max(160).optional(),
    expiresAt: z.iso.datetime({ offset: true }).optional(),
    decisionRequested: z.boolean().default(false),
  })
  .strict();
export const briefingInput = notificationInput.extend({
  deliveryMode: z.literal('voice').optional(),
});
type Input = z.infer<typeof notificationInput>;
const channelSchema = new Schema(
  {
    state: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    token: String,
    started: Date,
    telegramId: Number,
    acceptedAt: Date,
    next: Date,
    failureStage: String,
    failureCode: String,
  },
  { _id: false },
);
const schema = new Schema(
  {
    owner: { type: Number, required: true },
    id: { type: String, required: true },
    fingerprint: String,
    eventKey: String,
    canonicalId: String,
    source: String,
    title: String,
    message: String,
    priority: String,
    rank: Number,
    decision: Boolean,
    decisionTurn: String,
    decisionCancelledAt: Date,
    expires: { type: Date, required: true },
    purge: { type: Date, required: true },
    due: { type: Date, required: true },
    text: { type: channelSchema, required: true },
    voice: { type: channelSchema, required: true },
    session: String,
    sequence: Number,
    transportId: String,
  },
  { timestamps: true },
);
schema.index({ owner: 1, id: 1 }, { unique: true });
schema.index(
  { owner: 1, eventKey: 1 },
  { unique: true, partialFilterExpression: { eventKey: { $type: 'string' } } },
);
schema.index({ purge: 1 }, { expireAfterSeconds: 0 });
schema.index({ owner: 1, rank: -1, due: 1 });
export const Notice = model('DotNotice', schema);
const dispatchSchema = new Schema({ owner: Number, at: { type: Date, required: true } });
dispatchSchema.index({ at: 1 }, { expireAfterSeconds: 3600 });
export const Dispatch = model('DotNotificationDispatch', dispatchSchema);
type Row = InferSchemaType<typeof schema> & { _id: Types.ObjectId };
type Channel = 'text' | 'voice';
const channels: Channel[] = ['text', 'voice'];
export interface NotificationMedia {
  synthesize(text: string, stage: (stage: SpeechStage) => void): Promise<Buffer>;
  text(text: string, requestReply?: boolean): Promise<number>;
  voice(audio: Buffer, requestReply?: boolean): Promise<number>;
}
export function quiet(env: Env, priority: string, now: Date) {
  if (!env.NOTICE_QUIET_HOURS || (priority === 'urgent' && env.NOTICE_URGENT_OVERRIDE))
    return false;
  const [start, end] = env.NOTICE_QUIET_HOURS.split('-') as [string, string];
  const local = new Intl.DateTimeFormat('en-GB', {
    timeZone: env.USER_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(now);
  return start < end ? local >= start && local < end : local >= start || local < end;
}
function content(n: Row) {
  return (
    n.title +
    '\n' +
    n.message +
    (n.decision ? '\nReply with “Decision ' + n.id + '” followed by your response.' : '')
  );
}
function view(n: Row) {
  const summary = (c: Channel) => ({
    state: n[c].state,
    telegramMessageId: n[c].telegramId,
    acceptedAt: n[c].acceptedAt,
    failureStage: n[c].failureStage,
    failureCode: n[c].failureCode,
  });
  const decision = n.decision
    ? {
        decisionId: n._id.toString(),
        state: n.decisionCancelledAt
          ? 'cancelled'
          : n.decisionTurn
            ? 'claimed'
            : n.expires <= new Date()
              ? 'expired'
              : 'open',
      }
    : undefined;
  return {
    requestId: n.id,
    ...(decision ? { decision } : {}),
    text: summary('text'),
    voice: summary('voice'),
    expiresAt: n.expires,
  };
}
type Fence = { session: string; sequence: number; transportId: string };
export class Notifications {
  constructor(
    private env: Env,
    private media: NotificationMedia,
  ) {}
  get owner() {
    return this.env.TELEGRAM_OWNER_ID;
  }
  async status(
    id: string,
  ): Promise<ReturnType<typeof view> | { requestId: string; status: string }> {
    const row = await Notice.findOne({ owner: this.owner, id }).lean();
    if (row?.canonicalId) return this.status(row.canonicalId);
    return row ? view(row) : { requestId: id, status: 'unknown' };
  }
  async enqueue(input: Input, fence?: Fence) {
    noticeLog(input.requestId, input.deliveryMode ?? 'policy', 'request_received');
    if (!(await Preference.exists({ ownerId: this.owner, chatId: this.owner })))
      throw new AppError('OWNER_NOT_INITIALIZED');
    const mode =
      input.deliveryMode ??
      this.env.NOTICE_PRIORITY_MODES.split(',')[priorities.indexOf(input.priority)];
    if (mode !== 'text' && !this.env.KOKORO_MODEL_DIR) throw new AppError('KOKORO_UNAVAILABLE');
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(input, Object.keys(input).sort()))
      .digest('hex');
    const existing = await Notice.findOne({ owner: this.owner, id: input.requestId }).lean();
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new AppError('REQUEST_CONFLICT');
      return existing.canonicalId ? this.status(existing.canonicalId) : view(existing);
    }
    const now = Date.now(),
      expires = new Date(input.expiresAt ?? now + 86400000);
    if (+expires <= now || +expires > now + 7 * 86400000) throw new AppError('INVALID_EXPIRY');
    const eventKey = input.relatedEventId ? input.source + '|' + input.relatedEventId : undefined;
    try {
      const row = await Notice.create({
        owner: this.owner,
        id: input.requestId,
        source: input.source,
        title: input.title,
        message: input.message,
        priority: input.priority,
        rank: priorities.indexOf(input.priority),
        decision: input.decisionRequested,
        fingerprint,
        eventKey,
        ...fence,
        expires,
        purge: new Date(+expires + 7 * 86400000),
        due: new Date(
          now + (this.groupable(input, mode) ? this.env.NOTICE_AGGREGATE_SECONDS * 1000 : 0),
        ),
        text: { state: mode === 'voice' ? 'unused' : 'pending' },
        voice: { state: mode === 'text' ? 'unused' : 'pending' },
      });
      noticeLog(input.requestId, mode!, 'persisted');
      return view(row.toObject());
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      const row = await Notice.findOne({ owner: this.owner, id: input.requestId }).lean();
      if (row && row.fingerprint !== fingerprint) throw new AppError('REQUEST_CONFLICT');
      const match =
        row ?? (eventKey && (await Notice.findOne({ owner: this.owner, eventKey }).lean()));
      if (!match) throw error;
      if (row) return this.status(row.id);
      // Reserve the suppressed request ID too. Retrying it can only reference this receipt.
      const alias = await Notice.findOneAndUpdate(
        { owner: this.owner, id: input.requestId },
        {
          $setOnInsert: {
            fingerprint,
            canonicalId: match.id,
            due: match.due,
            expires: match.expires,
            purge: match.purge,
            text: { state: 'unused' },
            voice: { state: 'unused' },
          },
        },
        { upsert: true, returnDocument: 'after' },
      ).lean();
      if (alias.fingerprint !== fingerprint) throw new AppError('REQUEST_CONFLICT');
      return this.status(alias.id);
    }
  }
  private groupable(input: Input, mode: string | undefined) {
    return input.priority === 'low' && mode === 'text' && !input.decisionRequested;
  }
  async cancel(id: string) {
    const canonical = await Notice.findOne({ owner: this.owner, id }).select('canonicalId').lean();
    await Notice.updateOne(
      { owner: this.owner, id: canonical?.canonicalId ?? id },
      [
        {
          $set: {
            decisionCancelledAt: { $cond: ['$decision', '$$NOW', '$$REMOVE'] },
            'text.state': {
              $cond: [{ $eq: ['$text.state', 'pending'] }, 'cancelled', '$text.state'],
            },
            'voice.state': {
              $cond: [{ $eq: ['$voice.state', 'pending'] }, 'cancelled', '$voice.state'],
            },
          },
        },
      ],
      { updatePipeline: true },
    );
    return this.status(id);
  }
  async tick() {
    const now = new Date(),
      owner = this.owner;
    for (const c of channels) {
      await Notice.updateMany(
        { owner, [c + '.state']: 'sending', [c + '.started']: { $lt: new Date(+now - 120000) } },
        { $set: { [c + '.state']: 'delivery_unknown' } },
      );
      await Notice.updateMany(
        { owner, expires: { $lte: now }, [c + '.state']: 'pending' },
        { $set: { [c + '.state']: 'expired' } },
      );
    }
    const filter = (c: Channel) => ({
      owner,
      due: { $lte: now },
      expires: { $gt: now },
      [c + '.state']: 'pending',
      $or: [{ [c + '.next']: null }, { [c + '.next']: { $lte: now } }],
      ...(quiet(this.env, 'normal', now)
        ? { priority: { $in: this.env.NOTICE_URGENT_OVERRIDE ? ['urgent'] : [] } }
        : {}),
    });
    const rows = await Notice.find({ $or: channels.map(filter) })
      .sort({ rank: -1, due: 1, _id: 1 })
      .limit(12)
      .lean();
    for (const n of rows)
      for (const c of channels) {
        if (n[c].state !== 'pending' || (n[c].next && n[c].next > now)) continue;
        if (
          (await Dispatch.countDocuments({ owner, at: { $gt: new Date(Date.now() - 60000) } })) >=
          this.env.NOTICE_RATE_PER_MINUTE
        )
          return;
        const batch = [n];
        if (
          c === 'text' &&
          this.env.NOTICE_AGGREGATE_SECONDS &&
          n.priority === 'low' &&
          !n.decision &&
          n.voice.state === 'unused' &&
          !n.session
        ) {
          let size = content(n).length;
          // When the oldest digest window closes, include later arrivals from that window.
          const others = await Notice.find({
            owner: this.owner,
            _id: { $ne: n._id },
            priority: 'low',
            decision: false,
            session: null,
            'voice.state': 'unused',
            'text.state': 'pending',
            expires: { $gt: now },
            $or: [{ 'text.next': null }, { 'text.next': { $lte: now } }],
          })
            .sort({ due: 1, _id: 1 })
            .limit(12)
            .lean();
          for (const other of others) {
            if (size + content(other).length + 2 > 4000) continue;
            batch.push(other);
            size += content(other).length + 2;
          }
        }
        await this.dispatch(batch, c);
        // Reload candidates after every batch; an aggregate may have consumed several rows.
        return;
      }
  }
  private async dispatch(batch: Row[], c: Channel) {
    const token = randomUUID(),
      claimed: Row[] = [];
    let audio: Buffer | undefined;
    const n = batch[0]!;
    const started = Date.now();
    noticeLog(n.id, c, 'worker_started');
    if (c === 'voice') {
      let stage: SpeechStage | 'normalization' = 'normalization';
      try {
        noticeLog(n.id, c, stage);
        audio = await this.media.synthesize(normalizeSpeech(content(n)), (next) => {
          stage = next;
          noticeLog(n.id, c, next, { ms: Date.now() - started });
        });
        stage = 'encoding';
        if (
          audio.toString('ascii', 0, 4) !== 'OggS' ||
          audio.toString('ascii', 27 + audio[26]!, 35 + audio[26]!) !== 'OpusHead'
        )
          throw new AppError('INVALID_OPUS');
        noticeLog(n.id, c, 'encoded', { bytes: audio.length, ms: Date.now() - started });
      } catch (error) {
        const code = failureCode(error);
        noticeLog(n.id, c, stage, { failure: code, ms: Date.now() - started });
        await this.retry(n, c, 'pending', undefined, 0, stage, code);
        return;
      }
    }
    let counted = false;
    for (const item of batch) {
      if (
        item.session &&
        (!(await Conversation.exists({
          _id: item.session,
          ownerId: this.owner,
          status: 'active',
          sequence: item.sequence,
        })) ||
          (await Preference.exists({
            ownerId: this.owner,
            $or: [
              { cancelThrough: { $gte: Number(item.transportId) } },
              { lastSessionCommand: { $gte: Number(item.transportId) } },
            ],
          })))
      ) {
        await this.cancel(item.id);
        continue;
      }
      const now = new Date();
      if (quiet(this.env, item.priority!, now)) continue;
      if (!counted) {
        try {
          await Dispatch.create({ owner: this.owner, at: now });
        } catch (error) {
          noticeLog(n.id, c, 'dispatch_accounting', { failure: failureCode(error) });
          throw error;
        }
        counted = true;
      }
      const write = await Notice.updateOne(
        {
          _id: item._id,
          expires: { $gt: now },
          [c + '.state']: 'pending',
          $or: [{ [c + '.next']: null }, { [c + '.next']: { $lte: now } }],
        },
        { $set: { [c + '.state']: 'sending', [c + '.token']: token, [c + '.started']: now } },
      );
      if (write.modifiedCount) claimed.push(item);
    }
    if (!claimed.length) return;

    const filter = { owner: this.owner, [c + '.token']: token };
    const uploadAt = Date.now();
    for (const item of claimed) noticeLog(item.id, c, 'telegram_upload_started');
    let telegramId: number;
    try {
      telegramId =
        c === 'voice'
          ? await this.media.voice(audio!, ...(n.decision ? [true] : []))
          : await this.media.text(claimed.map(content).join('\n\n'), ...(n.decision ? [true] : []));
      if (!Number.isSafeInteger(telegramId) || telegramId <= 0)
        throw new AppError('INVALID_TELEGRAM_RECEIPT');
    } catch (error) {
      const response = (
        error as { response?: { error_code: number; parameters?: { retry_after: number } } }
      )?.response;
      const code = failureCode(error);
      for (const item of claimed)
        noticeLog(item.id, c, 'telegram_upload_failed', {
          failure: code,
          ms: Date.now() - uploadAt,
        });
      if (
        response?.error_code === 429 ||
        ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code)
      ) {
        for (const item of claimed)
          await this.retry(
            item,
            c,
            'sending',
            token,
            response?.parameters?.retry_after,
            'telegram_upload',
            code,
          );
      } else
        await Notice.updateMany(filter, {
          $set: {
            [c + '.failureCode']: code,
            [c + '.failureStage']: 'telegram_upload',
            [c + '.state']:
              response && response.error_code >= 400 && response.error_code < 500
                ? 'failed'
                : 'delivery_unknown',
          },
        });
      return;
    }
    for (const item of claimed)
      noticeLog(item.id, c, 'telegram_accepted', {
        messageId: telegramId,
        ms: Date.now() - uploadAt,
      });
    // Retrying this acknowledgement never repeats the Telegram operation.
    for (let attempt = 0; ; attempt++) {
      try {
        const saved = await Notice.updateMany(filter, {
          $set: {
            [c + '.state']: 'delivered',
            [c + '.telegramId']: telegramId,
            [c + '.acceptedAt']: new Date(),
          },
          $unset: { [c + '.failureCode']: 1, [c + '.failureStage']: 1 },
        });
        if (saved.matchedCount !== claimed.length) throw new Error('receipt count mismatch');
        for (const item of claimed)
          noticeLog(item.id, c, 'receipt_persisted', { messageId: telegramId });
        break;
      } catch (error) {
        for (const item of claimed)
          noticeLog(item.id, c, 'receipt_write_failed', {
            failure: failureCode(error),
            messageId: telegramId,
          });
        if (attempt === 2) throw error;
      }
    }
  }
  private async retry(
    n: Row,
    c: Channel,
    state: string,
    token?: string,
    after = 0,
    stage = 'synthesis',
    code = 'unclassified',
  ) {
    const attempts = n[c].attempts + 1;
    await Notice.updateOne(
      { _id: n._id, [c + '.state']: state, ...(token ? { [c + '.token']: token } : {}) },
      {
        $set: {
          [c + '.failureCode']: code,
          [c + '.failureStage']: stage,
          [c + '.state']: attempts >= 5 ? 'failed' : 'pending',
          [c + '.next']: new Date(Date.now() + 1000 * Math.max(after, 2 ** attempts)),
        },
        $inc: { [c + '.attempts']: 1 },
        $unset: { [c + '.token']: 1 },
      },
    );
  }
}
