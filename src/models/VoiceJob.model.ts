import { Schema, model } from 'mongoose';
const schema = new Schema(
  {
    ownerId: { type: Number, required: true },
    messageId: { type: Number, required: true },
    updateId: { type: Number, required: true },
    slot: Number,
    sttAt: Date,
    ttsAt: Date,
    replyMode: String,
    includeText: Boolean,
    runKey: String,
    fileId: String,
    replyTo:Number,
    text: String,
    transcript: String,
    stt: String,
    tts: String,
    duration: Number,
    sttMs: Number,
    ttsMs: Number,
    downloadMs: Number,
    reasonMs: Number,
    latencyMs: Number,
    waitMs: Number,
    state: { type: String, default: 'received' },
    part: { type: Number, default: 0 },
    attempts: { type: Number, default: 0 },
    fault: String,
    expiresAt: Date,
  },
  { timestamps: true },
);
schema.index(
  { ownerId: 1, slot: 1 },
  { unique: true, partialFilterExpression: { slot: { $type: 'number' } } },
);
schema.index({ ownerId: 1, messageId: 1 }, { unique: true });
schema.index({ ownerId: 1, state: 1, messageId: 1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const VoiceJob = model('VoiceJob', schema);
