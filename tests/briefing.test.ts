import { describe, it, expect, vi } from 'vitest';
import type { LlmProvider } from '../src/ai/providers/llm.types.js';
import { BriefingService } from '../src/ai/briefing.service.js';
import { validateBriefing, type BriefingContent } from '../src/ai/briefing.schema.js';
import { processBriefing, type BriefingDependencies } from '../src/scheduling/briefing.worker.js';
import type { StoredBriefing } from '../src/scheduling/briefing.repository.js';
import { DeliveryService } from '../src/delivery/delivery.service.js';
import type { AssistantEvent } from '../src/events/event.types.js';
import { scheduleJobs, type Queues } from '../src/scheduling/queues.js';
const event: AssistantEvent = {
  id: 'one',
  source: 'github',
  sourceEventId: '1',
  type: 'issue',
  title: 'Issue',
  description: 'An issue',
  priority: 'high',
  occurredAt: new Date(),
  detectedAt: new Date(),
  metadata: {},
};
const content: BriefingContent = {
  headline: 'Issue',
  summary: 'One issue',
  priority: 'high',
  sections: [{ source: 'github', title: 'Issue', content: 'An issue', eventIds: ['one'] }],
  actionItems: [],
  spokenBriefing: 'One issue.',
};
function fixture() {
  const b: StoredBriefing = {
    id: 'b',
    jobKey: 'job',
    windowStart: new Date(),
    windowEnd: new Date(),
    eventIds: ['one'],
    sourceStatus: [
      { source: 'gmail', status: 'unknown', lastSyncedAt: null, detail: 'not synced' },
    ],
    generationStatus: 'pending',
    deliveryStatus: 'pending',
    audioStatus: 'pending',
    createdAt: new Date(),
  };
  const deps: BriefingDependencies = {
    store: {
      find: vi.fn(async () => b),
      pending: vi.fn(async () => b),
      create: vi.fn(async () => b),
      update: vi.fn(async (_id, patch) => {
        Object.assign(b, patch);
      }),
    },
    events: {
      unreported: vi.fn(async () => [event]),
      byIds: vi.fn(async () => [event]),
      acknowledge: vi.fn(async () => {}),
    },
    generator: { generate: vi.fn(async () => structuredClone(content)) },
    delivery: { text: vi.fn(async () => {}), voice: vi.fn(async () => {}) },
    sources: async () => b.sourceStatus,
    chatId: 123,
    timezone: 'Europe/Luxembourg',
    retentionDays: 90,
  };
  return { deps, b };
}
describe('briefing pipeline', () => {
  it('rejects invented, wrongly sourced or omitted event references', () => {
    expect(() => validateBriefing({ ...content, sections: [] }, [event])).toThrow();
    expect(() =>
      validateBriefing({ ...content, sections: [{ ...content.sections[0], eventIds: ['fake'] }] }, [
        event,
      ]),
    ).toThrow();
    expect(validateBriefing(content, [event])).toEqual(content);
  });
  it('retries malformed structured outputs and fails safely after two attempts', async () => {
    const create = vi.fn().mockResolvedValue({ role: 'assistant', content: '{}' });
    const service = new BriefingService({ generate: create } as unknown as LlmProvider);
    await expect(service.generate([event], [])).rejects.toThrow('INVALID_AI_BRIEFING');
    expect(create).toHaveBeenCalledTimes(2);
  });
  it('retries synthesis independently after confirmed text', async () => {
    const { deps, b } = fixture();
    deps.voice = {
      generate: vi
        .fn()
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce(Buffer.from('fixture')),
    };
    await processBriefing('job', deps);
    expect(b.audioStatus).toBe('delivered');
    expect(deps.voice.generate).toHaveBeenCalledTimes(2);
    expect(deps.delivery.text).toHaveBeenCalledOnce();
    expect(deps.generator.generate).toHaveBeenCalledOnce();
    expect(deps.delivery.voice).toHaveBeenCalledOnce();
  });
  it('keeps events unreported when text delivery fails', async () => {
    const { deps, b } = fixture();
    vi.mocked(deps.delivery.text).mockRejectedValue(new Error('offline'));
    await expect(processBriefing('job', deps)).rejects.toThrow();
    expect(deps.events.acknowledge).not.toHaveBeenCalled();
    expect(b.deliveryStatus).toBe('failed');
    expect(b.completedAt).toBeUndefined();
  });
  it('preserves the text delivery when speech generation fails', async () => {
    const { deps, b } = fixture();
    deps.voice = { generate: vi.fn().mockRejectedValue(new Error('tts')) };
    await processBriefing('job', deps);
    expect(b.audioStatus).toBe('failed');
    expect(b.deliveryStatus).toBe('delivered');
    expect(deps.events.acknowledge).toHaveBeenCalledWith(['one'], 'b', 90);
    await processBriefing('job', deps);
    expect(deps.delivery.text).toHaveBeenCalledTimes(1);
    expect(b.generatedText).toContain('current status unknown');
  });
  it('reuses persisted generation on retry', async () => {
    const { deps } = fixture();
    vi.mocked(deps.delivery.text).mockRejectedValueOnce(new Error('network'));
    await expect(processBriefing('job', deps)).rejects.toThrow();
    await processBriefing('job', deps);
    expect(deps.generator.generate).toHaveBeenCalledTimes(1);
  });
  it('does not resend confirmed chunks after partial delivery failure', async () => {
    const done = new Set<number>();
    const provider = {
      sendText: vi
        .fn()
        .mockResolvedValueOnce('1')
        .mockRejectedValueOnce(new Error('failed'))
        .mockResolvedValue('2'),
      sendVoice: vi.fn(),
    };
    const service = new DeliveryService(provider, {
      delivered: async (_id, _channel, part) => done.has(part),
      begin: async () => {},
      finish: async (_id, _channel, part) => {
        done.add(part);
      },
      fail: async () => {},
    });
    await expect(service.text('b', 123, 'x'.repeat(5000))).rejects.toThrow();
    await service.text('b', 123, 'x'.repeat(5000));
    expect(provider.sendText).toHaveBeenCalledTimes(3);
    expect(provider.sendText.mock.calls[2]?.[1]).toHaveLength(1500);
  });
  it('upserts stable scheduler IDs and enforces global serial execution', async () => {
    const queue = () => ({ setGlobalConcurrency: vi.fn(), upsertJobScheduler: vi.fn() });
    const queues = { briefing: queue(), sync: queue(), monitoring: queue() };
    await scheduleJobs(queues as unknown as Queues, {
      BRIEFING_INTERVAL_HOURS: 8,
      SYNC_INTERVAL_MINUTES: 5,
      MONITOR_INTERVAL_SECONDS: 60,
    });
    expect(queues.briefing.upsertJobScheduler).toHaveBeenCalledWith(
      'owner-briefing-v1',
      { every: 28_800_000 },
      expect.any(Object),
    );
    expect(queues.briefing.setGlobalConcurrency).toHaveBeenCalledWith(1);
  });
});
