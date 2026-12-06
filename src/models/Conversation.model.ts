import { Schema, model } from 'mongoose';
import { randomUUID } from 'node:crypto';
const schema = new Schema({
  _id: { type: String, default: () => randomUUID() },
  ownerId: { type: Number, required: true },
  channel: { type: String, default: 'telegram' },
  status: { type: String, enum: ['active', 'closed'], default: 'active' },
  startedAt: { type: Date, default: Date.now },
  lastActivityAt: { type: Date, default: Date.now },
  endedAt: Date,
  summary: { type: String, default: '' },
  checkpoint: { type: Number, default: 0 },
  sequence: { type: Number, default: 0 },
  schemaVersion: { type: Number, default: 1 },
});
schema.index(
  { ownerId: 1, channel: 1 },
  { unique: true, partialFilterExpression: { status: 'active' } },
);
export const Conversation = model('Conversation', schema);
