import { Schema, model } from 'mongoose';
const schema = new Schema(
  {
    briefingId: { type: String, required: true },
    channel: { type: String, enum: ['text', 'voice'], required: true },
    part: { type: Number, required: true },
    status: {
      type: String,
      enum: ['pending', 'sending', 'delivered', 'failed'],
      default: 'pending',
    },
    attempts: { type: Number, default: 0 },
    attemptLog: { type: [{ at: Date, status: String, errorCode: String }], default: [] },
    providerMessageId: String,
    lastError: String,
    deliveredAt: Date,
  },
  { timestamps: true },
);
schema.index({ briefingId: 1, channel: 1, part: 1 }, { unique: true });
export const Delivery = model('Delivery', schema);
