import { Types } from 'mongoose';
import { Event } from '../models/Event.model.js';
import type { AssistantEvent, NewEvent } from './event.types.js';
export class EventRepository {
  async ingest(event: NewEvent) {
    // The unique compound index is the final arbiter when concurrent upserts race.
    try {
      await Event.updateOne(
        { source: event.source, sourceEventId: event.sourceEventId },
        {
          $setOnInsert: {
            ...event,
            title: event.title.slice(0, 300),
            description: event.description.slice(0, 2000),
            detectedAt: new Date(),
          },
        },
        { upsert: true },
      );
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 11000)) throw error;
    }
  }
  async unreported(end: Date, limit = 100): Promise<AssistantEvent[]> {
    const events = await Event.find({ reportedAt: { $exists: false }, detectedAt: { $lte: end } })
      .sort({ detectedAt: 1, _id: 1 })
      .limit(limit)
      .lean();
    return events.map((event) => ({ ...event, id: event._id.toString() }));
  }
  async byIds(ids: string[]): Promise<AssistantEvent[]> {
    const events = await Event.find({ _id: { $in: ids } }).lean();
    return events.map((event) => ({ ...event, id: event._id.toString() }));
  }
  async acknowledge(ids: string[], briefingId: string, retentionDays: number) {
    const now = new Date();
    await Event.updateMany(
      { _id: { $in: ids }, reportedAt: { $exists: false } },
      {
        $set: {
          reportedAt: now,
          briefingId: new Types.ObjectId(briefingId),
          expireAt: new Date(now.getTime() + retentionDays * 86_400_000),
        },
      },
    );
  }
}
