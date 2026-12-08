import { Input, type Telegram } from 'telegraf';
import type { Env } from '../config/env.js';
import { download } from './audio.js';
import { withAbort } from '../utils/async.js';
export interface VoiceTransport {
  activity(owner: number): Promise<unknown>;
  receive(file: string, signal: AbortSignal): Promise<Buffer>;
  text(owner: number, text: string, disablePreview?: boolean): Promise<unknown>;
  audio(owner: number, audio: Buffer, requestReply?: boolean): Promise<unknown>;
}
export function telegramVoice(env: Env, telegram: Telegram) {
  return {
    activity: (owner) => telegram.sendChatAction(owner, 'typing'),
    receive: async (file, signal) =>
      download(
        await withAbort(() => telegram.getFileLink(file), signal),
        env.TELEGRAM_BOT_TOKEN,
        env.VOICE_MAX_INPUT_BYTES,
        signal,
      ),
    text: (owner, text, disablePreview) =>
      disablePreview
        ? telegram.sendMessage(owner, text, { link_preview_options: { is_disabled: true } })
        : telegram.sendMessage(owner, text),
    audio: (owner, audio, requestReply = false) =>
      telegram.sendVoice(
        owner,
        Input.fromBuffer(
          audio,
          audio.toString('ascii', 0, 4) === 'OggS' ? 'chief.ogg' : 'chief.mp3',
        ),
        ...(requestReply ? [{ reply_markup: { force_reply: true as const } }] : []),
      ),
  } satisfies VoiceTransport;
}
