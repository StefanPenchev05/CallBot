import type { EventRepository } from '../events/event.repository.js';
import type { SourceStatus } from '../events/event.types.js';
import { formatBriefing, type BriefingService } from '../ai/briefing.service.js';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../utils/errors.js';
import type { DeliveryService } from '../delivery/delivery.service.js';
import type { BriefingStore } from './briefing.repository.js';
import { logger } from '../utils/logger.js';
import { errorInfo } from '../utils/errors.js';
export interface BriefingDependencies {
  store: BriefingStore;
  events: Pick<EventRepository, 'unreported' | 'byIds' | 'acknowledge'>;
  generator: Pick<BriefingService, 'generate'>;
  delivery: Pick<DeliveryService, 'text' | 'voice'> &
    Partial<Pick<DeliveryService, 'voiceConfirmed'>>;
  voice?: { generate(text: string): Promise<Buffer> };
  sources(): Promise<SourceStatus[]>;
  chatId: number;
  timezone: string;
  retentionDays: number;
}
// Called only by the globally serialized briefing queue, including manual briefings.
export async function processBriefing(jobKey: string, deps: BriefingDependencies) {
  const known = await deps.store.find(jobKey);
  if (known?.completedAt) return;
  const end = new Date();
  const b =
    (await deps.store.pending()) ??
    known ??
    (await deps.store.create(jobKey, await deps.events.unreported(end), await deps.sources(), end));
  try {
    if (!b.generatedText) {
      const events = await deps.events.byIds(b.eventIds);
      const content = await deps.generator.generate(events, b.sourceStatus);
      b.generatedText = formatBriefing(
        content,
        b.sourceStatus,
        b.windowStart,
        b.windowEnd,
        deps.timezone,
      );
      const unknown = b.sourceStatus
        .filter((s) => s.status !== 'connected')
        .map((s) => `${s.source}: current status unknown (${s.status}).`)
        .join(' ');
      b.spokenScript = `${content.spokenBriefing} ${unknown}`.slice(0, 4000);
      b.generationStatus = 'generated';
      await deps.store.update(b.id, {
        content,
        generatedText: b.generatedText,
        spokenScript: b.spokenScript,
        generationStatus: 'generated',
        audioStatus: deps.voice ? 'pending' : 'disabled',
      });
    }
    await deps.store.update(b.id, { deliveryStatus: 'delivering' });
    await deps.delivery.text(b.id, deps.chatId, b.generatedText);
    // A crash here is recovered by replaying the per-part ledger before acknowledging events.
    await deps.events.acknowledge(b.eventIds, b.id, deps.retentionDays);
    await deps.store.update(b.id, { deliveryStatus: 'delivered' });
  } catch (error) {
    await deps.store.update(b.id, {
      generationStatus: b.generationStatus === 'generated' ? 'generated' : 'failed',
      deliveryStatus: 'failed',
      lastError: 'BRIEFING_FAILED',
    });
    throw error;
  }
  if (b.audioStatus === 'sending')
    await deps.store.update(b.id, {
      audioStatus: (await deps.delivery.voiceConfirmed?.(b.id)) ? 'delivered' : 'delivery_unknown',
    });
  if (deps.voice && ['disabled', 'pending'].includes(b.audioStatus)) {
    let sending = false;
    try {
      let audio: Buffer;
      try {
        audio = await deps.voice.generate(b.spokenScript ?? '');
      } catch (error) {
        if (error instanceof AppError && error.code === 'SPEECH_RATE_LIMITED') throw error;
        await delay(500);
        audio = await deps.voice.generate(b.spokenScript ?? '');
      }
      await deps.store.update(b.id, { audioStatus: 'sending' });
      sending = true;
      await deps.delivery.voice(b.id, deps.chatId, audio);
      await deps.store.update(b.id, { audioStatus: 'delivered' });
    } catch (error) {
      logger.warn(
        { error: errorInfo(error), briefingId: b.id },
        'Voice delivery failed; text is delivered',
      );
      await deps.store.update(b.id, {
        audioStatus: sending ? 'delivery_unknown' : 'failed',
        lastError: 'VOICE_FAILED',
      });
    }
  }
  await deps.store.update(b.id, { completedAt: new Date() });
}
