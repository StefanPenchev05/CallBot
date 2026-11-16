import { Schema, model, type Types } from 'mongoose';
import type { NewEvent } from '../events/event.types.js';
export interface EventRecord extends NewEvent {
  detectedAt: Date;
  reportedAt?: Date;
  briefingId?: Types.ObjectId;
  expireAt?: Date;
}
const schema = new Schema<EventRecord>({
  source: { type: String, required: true },
  sourceEventId: { type: String, required: true },
  type: { type: String, required: true },
  title: { type: String, required: true },
  description: { type: String, default: '' },
  occurredAt: { type: Date, required: true },
  detectedAt: { type: Date, default: Date.now },
  priority: { type: String, required: true },
  metadata: { type: Schema.Types.Mixed, default: {} },
  reportedAt: Date,
  briefingId: Schema.Types.ObjectId,
  expireAt: Date,
});
schema.index({ source: 1, sourceEventId: 1 }, { unique: true });
schema.index({ reportedAt: 1, detectedAt: 1, _id: 1 });
schema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
export const Event = model<EventRecord>('Event', schema);
