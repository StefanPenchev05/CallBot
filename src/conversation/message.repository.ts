import { Conversation } from '../models/Conversation.model.js';
import { StoredMessage } from '../models/Message.model.js';
import { AppError } from '../utils/errors.js';
export interface Scope {
  ownerId: number;
  conversationId: string;
}
export function lookup(ownerId: number, transportId: string, role: 'user' | 'assistant') {
  return StoredMessage.findOne({ ownerId, transportId, role }).lean();
}
export async function append(
  scope: Scope,
  role: 'user' | 'assistant',
  content: string,
  transportId: string,
  retentionDays: number,
  model?: string,
) {
  const session = await Conversation.findOneAndUpdate(
    { _id: scope.conversationId, ownerId: scope.ownerId, status: 'active' },
    { $inc: { sequence: 1 }, $currentDate: { lastActivityAt: true } },
    { returnDocument: 'after' },
  ).lean();
  if (!session) throw new AppError('SESSION_CLOSED');
  return StoredMessage.findOneAndUpdate(
    { ownerId: scope.ownerId, role, transportId },
    {
      $setOnInsert: {
        ...scope,
        content,
        model,
        sequence: session.sequence,
        expiresAt: retentionDays ? new Date(Date.now() + retentionDays * 86400000) : undefined,
      },
    },
    { upsert: true, returnDocument: 'after' },
  ).lean();
}
export function hasLater(scope: Scope, sequence: number) {
  return StoredMessage.exists({ ...scope, sequence: { $gt: sequence } });
}
export function recent(scope: Scope, after: number, before: number) {
  return StoredMessage.find({ ...scope, sequence: { $gt: after, $lt: before } })
    .sort({ sequence: -1 })
    .limit(32)
    .lean();
}
export function older(scope: Scope, after: number, before: number) {
  return StoredMessage.find({ ...scope, sequence: { $gt: after, $lt: before } })
    .sort({ sequence: 1 })
    .limit(32)
    .lean();
}
