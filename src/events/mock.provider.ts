import type { EventRepository } from './event.repository.js';
export async function seedMockEvents(events: EventRepository) {
  await events.ingest({
    source: 'github',
    sourceEventId: 'mock-v1-issue',
    type: 'mock.issue',
    title: '[DEMO] Review the assistant setup',
    description:
      'Synthetic demo data: verify Telegram delivery and configure real integrations. This is not a real GitHub issue.',
    occurredAt: new Date(),
    priority: 'medium',
    metadata: { mock: true },
  });
}
