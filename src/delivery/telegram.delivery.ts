import { Input, type Telegram } from 'telegraf';
import type { DeliveryProvider } from './delivery.types.js';
export class TelegramDelivery implements DeliveryProvider {
  constructor(private readonly telegram: Telegram) {}
  async sendText(chatId: number, text: string) {
    return String(
      (
        await this.telegram.sendMessage(chatId, text, {
          link_preview_options: { is_disabled: true },
        })
      ).message_id,
    );
  }
  async sendVoice(chatId: number, audio: Buffer) {
    return String(
      (
        await this.telegram.sendVoice(
          chatId,
          Input.fromBuffer(
            audio,
            audio.toString('ascii', 0, 4) === 'OggS' ? 'briefing.ogg' : 'briefing.mp3',
          ),
          {
            caption: 'AI-generated voice briefing',
          },
        )
      ).message_id,
    );
  }
}
export function splitText(text: string, size = 3500) {
  const parts: string[] = [];
  let part = '';
  // Count UTF-16 units conservatively without splitting surrogate pairs.
  for (const character of text) {
    if (part.length + character.length > size) {
      parts.push(part);
      part = '';
    }
    part += character;
  }
  if (part) parts.push(part);
  return parts;
}
