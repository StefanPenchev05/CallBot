import type { Context, MiddlewareFn } from 'telegraf';
import { AppError } from '../../utils/errors.js';
export interface Actor {
  userId: number;
  chatId: number;
  chatType: string;
}
export function assertOwner(actor: Actor, ownerId: number) {
  if (actor.userId !== ownerId || actor.chatType !== 'private' || actor.chatId !== ownerId)
    throw new AppError('UNAUTHORIZED', 403);
}
export function ownerAuth(ownerId: number): MiddlewareFn<Context> {
  return async (ctx, next) => {
    if (ctx.from?.id !== ownerId || ctx.chat?.type !== 'private' || ctx.chat.id !== ownerId) return;
    await next();
  };
}
