import { Briefing, type BriefingRecord } from '../models/Briefing.model.js';
import type { AssistantEvent, SourceStatus } from '../events/event.types.js';
export type StoredBriefing = BriefingRecord & { id: string };
export interface BriefingStore {
  find(jobKey: string): Promise<StoredBriefing | null>;
  pending(): Promise<StoredBriefing | null>;
  create(
    jobKey: string,
    events: AssistantEvent[],
    sources: SourceStatus[],
    end: Date,
  ): Promise<StoredBriefing>;
  update(id: string, patch: Partial<BriefingRecord>): Promise<void>;
}
export class MongoBriefingStore implements BriefingStore {
  constructor(private readonly intervalHours = 8) {}
  async find(jobKey: string) {
    const b = await Briefing.findOne({ jobKey }).lean();
    return b ? { ...b, id: b._id.toString() } : null;
  }
  async pending() {
    const b = await Briefing.findOne({ completedAt: { $exists: false } })
      .sort({ createdAt: 1 })
      .lean();
    return b ? { ...b, id: b._id.toString() } : null;
  }
  async create(jobKey: string, events: AssistantEvent[], sources: SourceStatus[], end: Date) {
    const last = await Briefing.findOne({ completedAt: { $exists: true } })
      .sort({ windowEnd: -1 })
      .lean();
    const start = new Date(
      Math.min(
        last?.windowEnd.getTime() ?? end.getTime() - this.intervalHours * 3600_000,
        ...events.map((e) => e.detectedAt.getTime()),
      ),
    );
    const b = await Briefing.create({
      jobKey,
      windowStart: start,
      windowEnd: end,
      eventIds: events.map((e) => e.id),
      sourceStatus: sources,
    });
    return { ...b.toObject(), id: b._id.toString() };
  }
  async update(id: string, patch: Partial<BriefingRecord>) {
    await Briefing.updateOne({ _id: id }, { $set: patch });
  }
}
