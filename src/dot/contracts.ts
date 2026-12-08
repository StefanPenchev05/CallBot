import type { Actor } from '../bot/middleware/owner-auth.middleware.js';
/** The transport supplies the authenticated owner and a stable turn identity. */
export interface TurnResponder {
  respond(
    text: string,
    actor: Actor,
    transportId: string,
    signal?: AbortSignal,
    spoken?: boolean,
    replyTo?:number,
  ): Promise<string>;
}
export interface DotBridge {
  submitInstruction(input: { requestId: string; text: string }, signal: AbortSignal): Promise<void>;
  retrieveResponse(requestId: string, signal: AbortSignal): Promise<string>;
}
