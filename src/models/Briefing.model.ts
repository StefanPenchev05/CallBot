import { Schema, model } from 'mongoose';
import type { BriefingContent } from '../ai/briefing.schema.js';
import type { SourceStatus } from '../events/event.types.js';
export interface BriefingRecord {
  jobKey: string;
  windowStart: Date;
  windowEnd: Date;
  eventIds: string[];
  sourceStatus: SourceStatus[];
  content?: BriefingContent;
  generatedText?: string;
  spokenScript?: string;
  generationStatus: 'pending' | 'generated' | 'failed';
  deliveryStatus: 'pending' | 'delivering' | 'failed' | 'delivered';
  audioStatus: 'disabled' | 'pending' | 'delivered' | 'failed' | 'sending' | 'delivery_unknown';
  lastError?: string;
  createdAt: Date;
  completedAt?: Date;
}
const schema = new Schema<BriefingRecord>(
  {
    jobKey: { type: String, required: true, unique: true },
    windowStart: { type: Date, required: true },
    windowEnd: { type: Date, required: true },
    eventIds: { type: [String], default: [] },
    sourceStatus: { type: Schema.Types.Mixed, default: [] },
    content: Schema.Types.Mixed,
    generatedText: String,
    spokenScript: String,
    generationStatus: { type: String, default: 'pending' },
    deliveryStatus: { type: String, default: 'pending' },
    audioStatus: { type: String, default: 'disabled' },
    lastError: String,
    completedAt: Date,
  },
  { timestamps: true },
);
schema.index({ completedAt: 1, createdAt: 1 });
export const Briefing = model<BriefingRecord>('Briefing', schema);
