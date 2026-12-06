import type OpenAI from 'openai';
import { AppError } from '../utils/errors.js';
export class VoiceService {
  constructor(
    private readonly client: OpenAI,
    private readonly model: string,
    private readonly voice: string,
  ) {}
  async generate(script: string, signal?: AbortSignal) {
    const response = await this.client.audio.speech.create(
      {
        model: this.model,
        voice: this.voice,
        input: script.slice(0, 4000),
        response_format: 'mp3',
      },
      ...(signal ? [{ signal }] : []),
    );
    const audio = Buffer.from(await response.arrayBuffer());
    // Telegram sendVoice accepts MP3. Verify encoding rather than relabeling bytes.
    const mp3 =
      audio.subarray(0, 3).toString() === 'ID3' ||
      (audio[0] === 0xff && ((audio[1] ?? 0) & 0xe0) === 0xe0);
    if (!mp3 || audio.length > 49_000_000) throw new AppError('INVALID_AUDIO');
    return audio;
  }
}
