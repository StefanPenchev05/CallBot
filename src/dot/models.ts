import { Schema, model } from 'mongoose';
const subscription = new Schema({
  owner: { type: Number, required: true, unique: true },
  identity: { type: String, required: true },
  destination: { type: String, required: true },
  key: { type: String, required: true },
  previousKey: String,
  verifiedAt: Date,
  rotateUntil: Date,
  expires: { type: Date, required: true },
});
subscription.index({ expires: 1 }, { expireAfterSeconds: 0 });
export const DotSubscription = model('DotSubscription', subscription);
const receipt = new Schema(
  {
    owner: { type: Number, required: true },
    id: { type: String, required: true },
    kind: { type: String, enum: ['turn', 'notification'], required: true },
    subscription: String,
    transportId: String,
    waitUntil: Date,
    retryEventAt: Date,
    decision: {
      decisionId: String,
      telegramMessageId: Number,
      notificationId: String,
      relatedEventId: String,
      source: String,
    },
    eventStartedAt: Date,
    acknowledgedAt: Date,
    replyAt: Date,
    session: String,
    sequence: Number,
    answer: String,
    answerHash: String,
    state: { type: String, required: true },
    expires: { type: Date, required: true },
  },
  { timestamps: true },
);
receipt.index({ owner: 1, id: 1 }, { unique: true });
receipt.index({ expires: 1 }, { expireAfterSeconds: 0 });
export const DotReceipt = model('DotReceipt', receipt);
