import { voiceState } from './diagnostics.js';
import { randomUUID } from 'node:crypto';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import { Input, type Telegram } from 'telegraf';
import { setTimeout as delay } from 'node:timers/promises';
import { Preference } from '../models/Preference.model.js';
import { VoiceJob } from '../models/VoiceJob.model.js';
import { StoredMessage } from '../models/Message.model.js';
import { assertOwner, type Actor } from '../bot/middleware/owner-auth.middleware.js';
import type { AssistantService } from '../ai/assistant.service.js';
import type { SessionService } from '../conversation/session.service.js';
import type { Env } from '../config/env.js';
import type { Recognition, Synthesis } from './speech.js';
import { spokenCommand, spokenParts } from './speech.js';
import { cleanup, download, decode } from './audio.js';
import { withAbort } from '../utils/async.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
const terminal = ['completed', 'failed', 'cancelled', 'delivery_unknown'];
const scrub = { slot: 1, text: 1, transcript: 1, fileId: 1 } as const;
export type Incoming = {
  id: number;
  updateId: number;
  text?: string;
  fileId?: string;
  seconds?: number;
  bytes?: number;
};
export class VoiceConversation {
  private stopping = false;
  private current?: { id: number; controller: AbortController; done: Promise<void> };
  private queue: Queue;
  private worker?: Worker;
  constructor(
    private env: Env,
    private speech: Recognition & Synthesis,
    private assistant: AssistantService,
    private sessions: SessionService,
    private telegram: Telegram,
    connection: ConnectionOptions,
  ) {
    this.queue = new Queue('callbot-voice', {
      connection,
      prefix: env.QUEUE_PREFIX,
      defaultJobOptions: { removeOnComplete: 10, removeOnFail: 10 },
    });
  }
  private get ownerId() {
    return this.env.TELEGRAM_OWNER_ID;
  }
  async start(connection: ConnectionOptions) {
    await VoiceJob.init();
    await cleanup(this.env).catch(()=>logger.warn('Voice workspace cleanup deferred'));
    await this.queue.setGlobalConcurrency(1);
    await this.queue.upsertJobScheduler('recover', { every: 30000 }, { name: 'recover', data: {} });
    this.worker = new Worker(
      this.queue.name,
      async (job) => {
        if (job.name === 'recover') await cleanup(this.env).catch(()=>logger.warn('Voice workspace cleanup deferred'));
        await this.drain();
      },
      { connection, prefix: this.env.QUEUE_PREFIX, concurrency: 1 },
    );
    this.worker.on('error', () => logger.error('Voice worker unavailable'));
    this.worker.on('failed', () => logger.warn('Voice worker job failed'));
  }
  async close() {
    this.stopping = true;
    this.current?.controller.abort();
    await this.worker?.close();
    await this.queue.close();
  }
  async accept(actor: Actor, input: Incoming) {
    assertOwner(actor, this.ownerId);
    const pref = await Preference.findOne({ ownerId: this.ownerId }).lean();
    if (!pref) return 'Please send /start first.';
    if (
      input.fileId &&
      (!this.env.ENABLE_VOICE_INPUT ||
        (input.bytes ?? 0) > this.env.VOICE_MAX_INPUT_BYTES ||
        (input.seconds ?? 0) > this.env.VOICE_MAX_DURATION_SECONDS)
    )
      return 'Voice input is disabled or this recording exceeds the configured limits. Please use text or a shorter recording.';
    if (input.id <= (pref.cancelThrough ?? 0)) return;
    const identity = { ownerId: this.ownerId, messageId: input.id };
    if (await VoiceJob.exists(identity)) return;
    const claimed = new Set(
      await VoiceJob.distinct('slot', { ownerId: this.ownerId, slot: { $exists: true } }),
    );
    let accepted = false;
    for (let slot = 0; slot < this.env.VOICE_QUEUE_LIMIT; slot++) {
      if (claimed.has(slot)) continue;
      try {
        await VoiceJob.create({
          ...identity,
          slot,
          updateId: input.updateId,
          text: input.text,
          fileId: input.fileId,
        });
        accepted = true;
        break;
      } catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 11000)
          throw error;
        if (await VoiceJob.exists(identity)) return;
      }
    }
    if (!accepted) return 'The voice queue is full. Please try again later.';
    await this.queue.add('process', {}, { jobId: 'wake-' + input.updateId });
  }
  async cancel(id: number) {
    await Preference.updateOne({ ownerId: this.ownerId }, { $max: { cancelThrough: id } });
    if (this.current && this.current.id <= id) this.current.controller.abort();
    const filter = { ownerId: this.ownerId, messageId: { $lte: id } };
    await VoiceJob.updateMany(
      { ...filter, state: 'delivering' },
      { $set: { state: 'delivery_unknown', expiresAt: this.expiry() }, $unset: scrub },
    );
    await VoiceJob.updateMany(
      { ...filter, state: { $nin: terminal } },
      { $set: { state: 'cancelled', expiresAt: this.expiry() }, $unset: scrub },
    );
    if (this.current && this.current.id <= id) await this.current.done.catch(() => {});
  }
  private expiry() {
    return new Date(Date.now() + 7 * 86400000);
  }
  async status() {
    return (
      (await voiceState(this.env, VoiceJob.db.db!)) +
      '\nWorker ' +
      (this.worker?.isRunning() ? 'running' : 'offline')
    );
  }
  async drain() {
    const ownerId = this.ownerId;
    for (let n = 0; n < this.env.VOICE_QUEUE_LIMIT && !this.stopping; n++) {
      const job = await VoiceJob.findOne({ ownerId, state: { $nin: terminal } })
        .sort({ messageId: 1 })
        .lean();
      if (!job) return;
      const key = { ownerId, messageId: job.messageId };
      const runKey = randomUUID();
      const claimed = await VoiceJob.updateOne(
        { ...key, state: job.state, attempts: job.attempts },
        { $set: { runKey }, $inc: { attempts: 1 } },
      );
      if (!claimed.modifiedCount) continue;
      const live = { ...key, runKey, state: { $nin: terminal } };
      const controller = new AbortController();
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(this.env.VOICE_JOB_TIMEOUT_MS),
      ]);
      const actor = { userId: ownerId, chatId: ownerId, chatType: 'private' };
      const finish = async (state: string, fault?: string) => {
        await VoiceJob.updateOne(live, {
          $set: {
            state,
            fault,
            expiresAt: this.expiry(),
            latencyMs: Date.now() - job.createdAt.getTime(),
          },
          $unset: scrub,
        });
      };
      const check = async () => {
        signal.throwIfAborted();
        if (await Preference.exists({ ownerId, cancelThrough: { $gte: job.messageId } }))
          throw new AppError('VOICE_CANCELLED');
      };
      const send = async (index: number, fn: () => Promise<unknown>) => {
        if (index < job.part) return;
        await check();
        if (
          !(await VoiceJob.updateOne({ ...live, part: index }, { $set: { state: 'delivering' } }))
            .modifiedCount
        )
          throw new AppError('VOICE_CANCELLED');
        await withAbort(fn, signal);
        await VoiceJob.updateOne(
          { ...key, runKey, state: 'delivering' },
          { $set: { state: 'response_saved', part: index + 1 } },
        );
      };
      const process = async () => {
        if (job.state === 'delivering') {
          await finish('delivery_unknown');
          return;
        }
        if (job.attempts >= 3) {
          await finish('failed', 'RETRY_LIMIT');
          return;
        }
        await VoiceJob.updateOne(live, { $set: { waitMs: Date.now() - job.createdAt.getTime() } });
        let stage = 'transcription';
        try {
          await check();
          const pref = await Preference.findOne({ ownerId }).lean();
          const mode = job.replyMode ?? pref?.replyMode ?? this.env.VOICE_REPLY_MODE;
          const includeText = job.includeText ?? pref?.accompanyingText ?? false;
          await VoiceJob.updateOne(live, { $set: { replyMode: mode, includeText } });
          const speak =
            this.env.ENABLE_VOICE_REPLIES &&
            (mode === 'always_voice' || (mode === 'match_input' && Boolean(job.fileId)));
          const savedUser = await StoredMessage.findOne({
            ownerId,
            transportId: String(job.messageId),
            role: 'user',
          })
            .select('content')
            .lean();
          let text = savedUser?.content ?? job.text ?? job.transcript;
          if (!text && job.fileId) {
            await VoiceJob.updateOne(live, { $set: { state: 'downloading' } });
            void this.telegram.sendChatAction(ownerId, 'typing').catch(() => {});
            const start = Date.now();
            const url = await withAbort(() => this.telegram.getFileLink(job.fileId!), signal);
            const bytes = await download(
              url,
              this.env.TELEGRAM_BOT_TOKEN,
              this.env.VOICE_MAX_INPUT_BYTES,
              signal,
            );
            await VoiceJob.updateOne(live, {
              $set: { state: 'transcribing', downloadMs: Date.now() - start },
            });
            const pcm = await decode(this.env, bytes, signal);
            const result = await this.speech.transcribe(
              pcm,
              signal,
              bytes.subarray(0, 4).toString() === 'OggS' ? bytes : undefined,
            );
            text = result.text;
            await VoiceJob.updateOne(live, {
              $set: {
                transcript: text,
                stt: result.provider,
                sttMs: result.milliseconds,
                sttAt: new Date(),
                duration: pcm.length / 32000,
                state: 'transcribed',
              },
            });
          }
          if (!text) throw new AppError('INVALID_TRANSCRIPT');
          await check();
          stage = 'reasoning';
          const cmd = job.fileId ? spokenCommand(text) : undefined;
          let answer: string;
          if (cmd === 'cancel') {
            await Preference.updateOne({ ownerId }, { $max: { cancelThrough: job.messageId - 1 } });
            answer = 'Pending earlier speech stopped.';
          } else if (cmd === 'clarify')
            answer = 'Do you want to end this conversation or cancel pending speech?';
          else if (cmd) answer = await this.sessions.command(cmd, actor, job.messageId);
          else {
            const start = Date.now();
            await VoiceJob.updateOne(live, { $set: { state: 'reasoning' } });
            answer = await this.assistant.respond(
              text,
              actor,
              String(job.messageId),
              signal,
              speak,
            );
            if (
              await StoredMessage.exists({
                ownerId,
                transportId: String(job.messageId),
                role: 'assistant',
              })
            ) {
              await VoiceJob.updateOne(live, {
                $set: { state: 'response_saved', reasonMs: Date.now() - start },
                $unset: { transcript: 1, text: 1 },
              });
            }
            const meta = await VoiceJob.findOne(key).lean();
            await StoredMessage.updateOne(
              { ownerId, transportId: String(job.messageId), role: 'user' },
              {
                $set: {
                  modality: job.fileId ? 'voice' : 'text',
                  speechProvider: meta?.stt,
                  audioSeconds: meta?.duration,
                  updateId: job.updateId,
                },
              },
            );
          }
          await check();
          const sendText = () =>
            this.telegram.sendMessage(ownerId, answer, {
              link_preview_options: { is_disabled: true },
            });
          let outputProvider = job.tts;
          if (speak) {
            stage = 'synthesis';
            const parts = spokenParts(answer);
            if (!parts.length) throw new AppError('INVALID_SPEECH_TEXT');
            for (const [i, part] of parts.entries()) {
              if (i < job.part) continue;
              await check();
              await VoiceJob.updateOne(live, { $set: { state: 'synthesizing' } });
              let result;
              try {
                result = await this.speech.synthesize(part, signal);
              } catch (error) {
                if (
                  job.attempts === 0 &&
                  !(error instanceof AppError && error.code === 'SPEECH_RATE_LIMITED')
                ) {
                  await delay(1000, undefined, { signal });
                  result = await this.speech.synthesize(part, signal);
                } else throw error;
              }
              outputProvider = result.provider;
              await VoiceJob.updateOne(live, {
                $set: { tts: result.provider, ttsMs: result.milliseconds, ttsAt: new Date() },
              });
              await send(i, () =>
                this.telegram.sendVoice(ownerId, Input.fromBuffer(result.audio, 'chief.mp3')),
              );
            }
            if (includeText) await send(parts.length, sendText);
          } else await send(0, sendText);
          await StoredMessage.updateOne(
            { ownerId, transportId: String(job.messageId), role: 'assistant' },
            {
              $set: {
                modality: speak ? 'voice' : 'text',
                speechProvider: outputProvider,
                updateId: job.updateId,
              },
            },
          );
          await finish('completed');
        } catch {
          const state = await VoiceJob.findOne(key).lean();
          if (!state || state.runKey !== runKey || terminal.includes(state.state)) return;
          if (state.state === 'delivering') {
            await finish('delivery_unknown');
            return;
          }
          if (this.stopping) return;
          if (
            controller.signal.aborted ||
            (await Preference.exists({ ownerId, cancelThrough: { $gte: job.messageId } }))
          ) {
            await finish('cancelled');
            return;
          }
          const stored =
            stage === 'synthesis'
              ? await StoredMessage.findOne({
                  ownerId,
                  transportId: String(job.messageId),
                  role: 'assistant',
                }).lean()
              : null;
          const message =
            stored?.content ??
            (stage === 'transcription'
              ? 'I could not transcribe that audio. Please retry or use text.'
              : 'I could not complete that request. Your session is available for a retry.');
          if (!(await VoiceJob.updateOne(live, { $set: { state: 'delivering' } })).modifiedCount)
            return;
          try {
            await withAbort(
              () => this.telegram.sendMessage(ownerId, message),
              AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
            );
            if (stored)
              await StoredMessage.updateOne(
                { _id: stored._id, ownerId },
                { $set: { modality: 'text', updateId: job.updateId } },
              );
            await finish('failed', stage);
          } catch {
            await finish('delivery_unknown', stage);
          }
        }
      };
      const done = process();
      this.current = { id: job.messageId, controller, done };
      try {
        await done;
      } finally {
        this.current = undefined;
      }
    }
  }
}
