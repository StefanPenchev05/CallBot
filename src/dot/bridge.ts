import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Env } from '../config/env.js';
import { encrypt, decrypt } from '../utils/encryption.js';
import { AppError } from '../utils/errors.js';
import { secureEqual } from '../app.js';
import { DotReceipt, DotSubscription } from './models.js';
import { postEvent, signedHeaders, type PostEvent } from './webhook.js';
import type { DotBridge, TurnResponder } from './contracts.js';
import type { SessionService } from '../conversation/session.service.js';
import { append, lookup } from '../conversation/message.repository.js';
import { Conversation } from '../models/Conversation.model.js';
import { Preference } from '../models/Preference.model.js';
import { Notice, type Notifications } from './notifications.js';
export const eventName = 'callbot.instruction';
export class EventBridge implements DotBridge {
  constructor(
    private env: Env,
    private sendTest: () => Promise<unknown>,
    private post: PostEvent = postEvent,
  ) {}
  private get owner() {
    return this.env.TELEGRAM_OWNER_ID;
  }
  private get context() {
    return 'callbot:dot:' + this.owner + ':' + this.env.DOT_OAUTH_SUBJECT;
  }
  private destination(value: string, requirePin = true) {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      (requirePin && url.origin !== this.env.DOT_CALLBACK_ORIGIN) ||
      url.username ||
      url.password ||
      url.hash
    )
      throw new AppError('DOT_DESTINATION_BLOCKED');
    return url;
  }
  async subscribe(value: string, key: string, ttl: number, tokenExpiry: number) {
    const bytes = Buffer.from(key.slice(6), 'base64');
    if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(key) || bytes.length < 24 || bytes.length > 64)
      throw new AppError('DOT_INVALID_SECRET');
    // During private acceptance, expose only the origin to the local operator.
    // Enrollment never contacts the unpinned endpoint or persists a subscription.
    if (!this.env.DOT_CALLBACK_ORIGIN && this.env.DOT_MCP_TLS_DIR) {
      const candidate = this.destination(value, false);
      await writeFile(
        join(this.env.DOT_MCP_TLS_DIR, 'callback-origin.candidate'),
        candidate.origin + '\n',
        {
          mode: 0o600,
          flag: 'wx',
        },
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      throw new AppError('DOT_CALLBACK_PIN_REQUIRED');
    }
    const url = this.destination(value);
    const identity = createHash('sha256')
      .update(this.context + '|' + url.href + '|' + eventName)
      .digest('hex');
    const old = await DotSubscription.findOne({ owner: this.owner }).lean();
    if (old && old.identity !== identity && old.expires.getTime() > Date.now())
      throw new AppError('DOT_ALREADY_SUBSCRIBED');
    const now = new Date();
    const previous = old?.identity === identity ? old : undefined;
    const sameKey =
      previous && secureEqual(decrypt(previous.key, this.env.ENCRYPTION_KEY!, this.context), key);
    const cached =
      sameKey &&
      previous.expires > now &&
      previous.verifiedAt &&
      now.getTime() - previous.verifiedAt.getTime() < 60000;
    if (!cached) {
      const challenge = randomUUID(),
        body = JSON.stringify({ type: 'verification', challenge });
      const res = await this.post(
        url,
        signedHeaders(randomUUID(), identity, body, [key]),
        body,
        AbortSignal.timeout(10000),
      );
      if (
        res.status < 200 ||
        res.status >= 300 ||
        !secureEqual(String(JSON.parse(res.body).challenge), challenge)
      )
        throw new AppError('DOT_CALLBACK_VERIFICATION_FAILED');
    }
    const expires = new Date(Math.min(Date.now() + ttl, tokenExpiry * 1000));
    if (expires.getTime() <= Date.now()) throw new AppError('DOT_AUTH_EXPIRED');
    const write = await DotSubscription.updateOne(
      old ? { _id: old._id, key: old.key } : { owner: this.owner, identity },
      {
        $set: {
          identity,
          verifiedAt: cached ? previous.verifiedAt : now,
          destination: encrypt(url.href, this.env.ENCRYPTION_KEY!, this.context),
          key: encrypt(key, this.env.ENCRYPTION_KEY!, this.context),
          previousKey: sameKey ? previous.previousKey : (previous?.key ?? null),
          rotateUntil: sameKey ? previous.rotateUntil : new Date(now.getTime() + 60000),
          expires,
        },
      },
      { upsert: !old },
    );
    if (!write.matchedCount && !write.upsertedCount) throw new AppError('DOT_SUBSCRIPTION_CHANGED');
    return { id: identity, refreshBefore: expires.toISOString(), cursor: null, truncated: false };
  }
  async unsubscribe(value: string) {
    const identity = createHash('sha256')
      .update(this.context + '|' + this.destination(value).href + '|' + eventName)
      .digest('hex');
    await DotSubscription.deleteOne({ owner: this.owner, identity });
    return {};
  }
  async submitInstruction(input: { requestId: string; text: string }, signal: AbortSignal) {
    const record = await DotReceipt.findOne({
      owner: this.owner,
      id: input.requestId,
      kind: 'turn',
    }).lean();
    if (!record) throw new AppError('DOT_REQUEST_UNKNOWN');
    if (record.state === 'closed' || record.expires <= new Date())
      throw new AppError('DOT_REQUEST_CLOSED');
    if (record.state !== 'pending') return;
    for (let attempt = 0; attempt < 3; attempt++) {
      const sub = await DotSubscription.findOne({
        owner: this.owner,
        expires: { $gt: new Date() },
      }).lean();
      if (!sub || (record.subscription && record.subscription !== sub.identity))
        throw new AppError('DOT_NO_SUBSCRIPTION');
      const unwrap = (v: string) => decrypt(v, this.env.ENCRYPTION_KEY!, this.context);
      const keys = [unwrap(sub.key)];
      if (sub.previousKey && sub.rotateUntil && sub.rotateUntil > new Date())
        keys.push(unwrap(sub.previousKey));
      if (
        !record.session ||
        !record.transportId ||
        !(await this.currentTurn(record.session, record.sequence, record.transportId))
      )
        throw new AppError('DOT_REQUEST_CLOSED');
      let decision;
      if (record.decision?.notificationId) {
        const bound = await Notice.findOne({
          owner: this.owner,
          id: record.decision.notificationId,
          ...(record.decision.decisionId ? { _id: record.decision.decisionId } : {}),
          decision: true,
          decisionTurn: record.id,
          decisionCancelledAt: null,
          expires: { $gt: new Date() },
        }).lean();
        const accepted = bound
          ? [bound.text, bound.voice]
              .filter((ch) => ch.state === 'delivered' && ch.telegramId)
              .map((ch) => ch.telegramId)
          : [];
        const telegramMessageId = record.decision.telegramMessageId ?? accepted[0];
        if (!bound || !telegramMessageId || !accepted.includes(telegramMessageId)) {
          await DotReceipt.updateOne(
            { _id: record._id, state: 'pending' },
            { $set: { state: 'closed' } },
          );
          throw new AppError('DOT_REQUEST_CLOSED');
        }
        decision = { ...record.decision, decisionId: bound._id.toString(), telegramMessageId };
      }
      const body = JSON.stringify({
        eventId: input.requestId,
        name: eventName,
        timestamp: record.createdAt.toISOString(),
        data: { requestId: input.requestId, text: input.text, ...(decision ? { decision } : {}) },
        cursor: null,
      });
      const claim = await DotReceipt.updateOne(
        {
          _id: record._id,
          state: 'pending',
          expires: { $gt: new Date() },
          subscription: { $in: [null, sub.identity] },
        },
        { $set: { subscription: sub.identity } },
      );
      if (!claim.matchedCount) return;
      const url = this.destination(unwrap(sub.destination));
      await DotReceipt.updateOne(
        { _id: record._id, eventStartedAt: null },
        { $set: { eventStartedAt: new Date() } },
      );
      let res;
      try {
        res = await this.post(
          url,
          signedHeaders(input.requestId, sub.identity, body, keys),
          body,
          AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        );
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof AppError || attempt === 2) throw error;
        await delay(400 * 2 ** attempt, undefined, { signal });
        continue;
      }
      if (res.status === 410) {
        await DotSubscription.deleteOne({ _id: sub._id, key: sub.key });
        break;
      }
      if (res.status >= 200 && res.status < 300) {
        await DotReceipt.updateOne(
          { _id: record._id, acknowledgedAt: null },
          { $set: { acknowledgedAt: new Date() } },
        );
        await DotReceipt.updateOne(
          { owner: this.owner, id: input.requestId, state: 'pending' },
          { $set: { state: 'accepted' } },
        );
        return;
      }
      if (res.status !== 429 && res.status < 500) break;
      if (attempt < 2) await delay(400 * 2 ** attempt, undefined, { signal });
    }
    throw new AppError('DOT_EVENT_REJECTED');
  }
  async retrieveResponse(requestId: string, signal: AbortSignal) {
    for (;;) {
      signal.throwIfAborted();
      const receipt = await DotReceipt.findOne({
        owner: this.owner,
        id: requestId,
        kind: 'turn',
      }).lean();
      if (!receipt || receipt.state === 'closed') throw new AppError('DOT_REQUEST_CLOSED');
      if (receipt.answer) return receipt.answer;
      await delay(350, undefined, { signal });
    }
  }
  async recoverPublication() {
    const now = new Date();
    const r = await DotReceipt.findOneAndUpdate(
      {
        owner: this.owner,
        kind: 'turn',
        state: 'pending',
        retryEventAt: { $lte: now },
        expires: { $gt: now },
      },
      { $set: { retryEventAt: new Date(Date.now() + 60000) } },
      { sort: { retryEventAt: 1 }, returnDocument: 'after' },
    ).lean();
    if (!r?.session || !r.transportId) return;
    const sub = await DotSubscription.findOne({ owner: this.owner, expires: { $gt: now } }).lean();
    if (!sub || (r.subscription && r.subscription !== sub.identity)) return;
    if (!(await this.currentTurn(r.session, r.sequence, r.transportId))) {
      await DotReceipt.updateOne({ _id: r._id, state: 'pending' }, { $set: { state: 'closed' } });
      return;
    }
    const original = await lookup(this.owner, r.transportId, 'user');
    if (original?.conversationId === r.session && original.sequence === r.sequence)
      await this.submitInstruction(
        { requestId: r.id, text: original.content },
        AbortSignal.timeout(35000),
      );
  }
  private async currentTurn(
    session: string,
    sequence: number | null | undefined,
    transportId: string,
  ) {
    return (
      !!(await Conversation.exists({
        _id: session,
        ownerId: this.owner,
        status: 'active',
        sequence,
      })) &&
      !(await Preference.exists({
        ownerId: this.owner,
        $or: [
          { cancelThrough: { $gte: Number(transportId) } },
          { lastSessionCommand: { $gte: Number(transportId) } },
        ],
      }))
    );
  }
  // Only release an answer to the current session and an uncancelled owner turn.
  async forwardLate(notices: Notifications) {
    const now = new Date();
    const r = await DotReceipt.findOneAndUpdate(
      {
        owner: this.owner,
        kind: 'turn',
        $or: [
          { state: { $in: ['answered', 'forwarding'] }, waitUntil: { $lte: now } },
          { state: 'consuming', updatedAt: { $lte: new Date(+now - 120000) } },
        ],
        expires: { $gt: now },
      },
      { $set: { state: 'forwarding' } },
      { returnDocument: 'after' },
    ).lean();
    if (!r?.session || !r.transportId || !r.answer || r.sequence == null) return;
    if (await this.currentTurn(r.session, r.sequence, r.transportId)) {
      await notices.enqueue(
        {
          requestId: 'late_' + r.id,
          source: 'general',
          title: 'Chief’s reply',
          message: r.answer,
          priority: 'normal',
          deliveryMode: 'text',
          decisionRequested: false,
          expiresAt: r.expires.toISOString(),
        },
        { session: r.session, sequence: r.sequence, transportId: r.transportId },
      );
    }
    await DotReceipt.updateOne(
      { _id: r._id, state: 'forwarding' },
      { $set: { state: 'closed' }, $unset: { answer: 1 } },
    );
  }
  async reply(id: string, answer: string) {
    const answerHash = createHash('sha256').update(answer).digest('hex');
    const acknowledged = await DotReceipt.exists({
      owner: this.owner,
      id,
      kind: 'turn',
      answerHash,
      expires: { $gt: new Date() },
    });
    if (acknowledged) return { id, status: 'received' };
    const r = await DotReceipt.findOne({
      owner: this.owner,
      id,
      kind: 'turn',
      state: { $in: ['pending', 'accepted', 'answered'] },
      expires: { $gt: new Date() },
    }).lean();
    if (
      !r ||
      !r.subscription ||
      !r.session ||
      !r.transportId ||
      !(await this.currentTurn(r.session, r.sequence, r.transportId)) ||
      !(await DotSubscription.exists({
        owner: this.owner,
        identity: r.subscription,
        expires: { $gt: new Date() },
      }))
    )
      throw new AppError('DOT_REQUEST_CLOSED');
    if (r.answer === answer) return { id, status: 'received' };
    const write = await DotReceipt.updateOne(
      { _id: r._id, state: { $in: ['pending', 'accepted'] } },
      { $set: { answer, answerHash, state: 'answered', replyAt: new Date() } },
    );
    if (!write.modifiedCount && !(await DotReceipt.exists({ _id: r._id, answerHash })))
      throw new AppError('DOT_REPLY_CONFLICT');
    return { id, status: 'received' };
  }
  async notification(id: string) {
    if (!(await Preference.exists({ ownerId: this.owner, chatId: this.owner })))
      throw new AppError('OWNER_NOT_INITIALIZED');
    try {
      await DotReceipt.create({
        owner: this.owner,
        id,
        kind: 'notification',
        state: 'sending',
        expires: new Date(Date.now() + 7 * 86400000),
      });
    } catch (e) {
      if (!e || typeof e !== 'object' || !('code' in e) || e.code !== 11000) throw e;
      return this.status(id);
    }
    try {
      await this.sendTest();
      await DotReceipt.updateOne({ owner: this.owner, id }, { $set: { state: 'delivered' } });
    } catch {
      await DotReceipt.updateOne(
        { owner: this.owner, id },
        { $set: { state: 'delivery_unknown' } },
      );
    }
    return this.status(id);
  }
  async status(id: string) {
    const r = await DotReceipt.findOne({ owner: this.owner, id }).lean();
    return { id, status: r?.state ?? 'unknown' };
  }
}
export function dotResponder(
  env: Env,
  sessions: SessionService,
  bridge?: DotBridge,
): TurnResponder {
  return {
    async respond(text, actor, transportId, cancellation, _spoken, replyTo) {
      const ownerId = env.TELEGRAM_OWNER_ID;
      const waitUntil = new Date(Date.now() + env.LLM_TIMEOUT_MS);
      const timer = AbortSignal.timeout(env.LLM_TIMEOUT_MS);
      const signal = cancellation ? AbortSignal.any([timer, cancellation]) : timer;
      let prepared: { id: string; session: string; sequence: number; content: string } | undefined;
      const initial = await sessions.locked(actor, async () => {
        if (!bridge) return 'CallBot has no connected Dot bridge. Please message Chief in ChatGPT.';
        signal.throwIfAborted();
        const last = await lookup(ownerId, transportId, 'assistant');
        if (last) return last.content;
        const pref = await Preference.findOne({ ownerId })
          .select('lastSessionCommand cancelThrough')
          .lean();
        if (
          Number(transportId) <= Math.max(pref?.lastSessionCommand ?? 0, pref?.cancelThrough ?? 0)
        )
          throw new AppError('DOT_REQUEST_CLOSED');
        const pending = {
          owner: ownerId,
          decision: true,
          decisionCancelledAt: null,
          expires: { $gt: new Date() },
          $or: [{ 'text.state': 'delivered' }, { 'voice.state': 'delivered' }],
        };
        const match = /^decision\s+([A-Za-z0-9_-]{1,80})[,:]?\s+(.+)$/is.exec(text.trim());
        const quoted = replyTo
          ? await Notice.findOne({
              owner: ownerId,
              decision: true,
              $or: [{ 'text.telegramId': replyTo }, { 'voice.telegramId': replyTo }],
            })
              .select('id')
              .lean()
          : undefined;
        if (match && replyTo && quoted?.id !== match[1])
          return 'The quoted notification and decision ID do not match.';
        const decisionId = match?.[1] ?? quoted?.id;
        if (
          !decisionId &&
          (/\b(approv(?:e|ed|al)|confirm(?:ed)?|authori[sz]e|reject|decline|go ahead|do it|send it)\b/i.test(
            text,
          ) ||
            /^\s*(yes|no|ok(?:ay)?)\b/i.test(text))
        )
          return 'Which notification do you mean? Reply with Decision, its request ID, and your response.';
        const session = await sessions.resume();
        const scope = { ownerId, conversationId: session._id };
        const prior = await lookup(ownerId, transportId, 'user');
        if (prior && (prior.conversationId !== session._id || prior.sequence !== session.sequence))
          throw new AppError('DOT_REQUEST_CLOSED');
        const id = createHash('sha256')
          .update(ownerId + '|' + session._id + '|' + transportId)
          .digest('hex');
        const decision = decisionId
          ? await Notice.findOneAndUpdate(
              {
                ...pending,
                id: decisionId,
                decisionTurn: { $in: [null, id] },
                ...(replyTo
                  ? {
                      $or: [
                        { 'text.telegramId': replyTo, 'text.state': 'delivered' },
                        { 'voice.telegramId': replyTo, 'voice.state': 'delivered' },
                      ],
                    }
                  : {}),
              },
              { $set: { decisionTurn: id } },
              { returnDocument: 'after' },
            ).lean()
          : undefined;
        if (decisionId && !decision)
          return 'That decision is unavailable. Check the notification ID.';
        const user =
          prior ??
          (await append(scope, 'user', text, transportId, env.MESSAGE_RETENTION_DAYS, {
            expectedSequence: session.sequence,
          }));
        if (user.conversationId !== session._id) throw new AppError('DOT_REQUEST_CLOSED');
        await DotReceipt.updateOne(
          { owner: ownerId, id },
          {
            $setOnInsert: {
              kind: 'turn',
              transportId,
              session: session._id,
              sequence: user.sequence,
              state: 'pending',
              decision: decision
                ? {
                    notificationId: decision.id,
                    decisionId: decision._id.toString(),
                    telegramMessageId:
                      replyTo ?? decision.text.telegramId ?? decision.voice.telegramId,
                    source: decision.source,
                    relatedEventId: decision.eventKey?.slice(decision.source!.length + 1),
                  }
                : undefined,
              waitUntil,
              retryEventAt: new Date(Date.now() + env.LLM_TIMEOUT_MS + 30000),
              expires: new Date(Date.now() + 86400000),
            },
          },
          { upsert: true },
        );
        prepared = { id, session: session._id, sequence: user.sequence, content: user.content };
        return '';
      });
      if (!prepared || !bridge) return initial;
      const turn = prepared;
      try {
        await bridge.submitInstruction({ requestId: turn.id, text: turn.content }, signal);
        const answer = await bridge.retrieveResponse(turn.id, signal);
        return await sessions.locked(actor, async () => {
          signal.throwIfAborted();
          const cached = await lookup(ownerId, transportId, 'assistant');
          if (cached) return cached.content;
          const claim = await DotReceipt.updateOne(
            { owner: ownerId, id: turn.id, state: 'answered' },
            { $set: { state: 'consuming' } },
          );
          if (!claim.modifiedCount) return 'Chief’s reply is being handled separately.';
          await append(
            { ownerId, conversationId: turn.session },
            'assistant',
            answer,
            transportId,
            env.MESSAGE_RETENTION_DAYS,
            { expectedSequence: turn.sequence, model: 'personal-dot' },
          );
          await DotReceipt.updateOne(
            { owner: ownerId, id: turn.id, state: 'consuming' },
            { $set: { state: 'closed' }, $unset: { answer: 1 } },
          );
          return answer;
        });
      } catch (e) {
        if (e instanceof AppError && e.code === 'DOT_NO_SUBSCRIPTION')
          return 'Chief has no active CallBot event subscription. Open Chief in ChatGPT to resume monitoring. This turn can retry while it remains current.';
        if (timer.aborted && !cancellation?.aborted)
          return 'Chief is still working. A later reply can arrive separately while this session remains current.';
        throw e;
      }
    },
  };
}
