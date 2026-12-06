import { Schema, model } from 'mongoose';
const schema = new Schema({
  ownerId: { type: Number, required: true },
  conversationId: { type: String, required: true },
  role: { type: String, enum: ['user', 'assistant'], required: true },
  content: { type: String, required: true },
  timestamp: { type: Date, default: Date.now },
  sequence: { type: Number, required: true },
  modality: String,
  speechProvider: String,
  audioSeconds: Number,
  updateId: Number,
  transportId: String,
  model: String,
  expiresAt: Date,
});
schema.index({ ownerId: 1, conversationId: 1, sequence: 1 }, { unique: true });
schema.index(
  { ownerId: 1, transportId: 1, role: 1 },
  { unique: true, partialFilterExpression: { transportId: { $type: 'string' } } },
);
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const StoredMessage = model('Message', schema);
