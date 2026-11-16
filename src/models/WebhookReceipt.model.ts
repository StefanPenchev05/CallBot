import { model, Schema } from 'mongoose';
const schema = new Schema({
  deliveryId: { type: String, required: true, unique: true },
  receivedAt: { type: Date, default: Date.now, expires: 90 * 86400 },
});
export const WebhookReceipt = model('WebhookReceipt', schema);
