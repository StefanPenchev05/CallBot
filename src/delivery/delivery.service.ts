import { errorInfo } from '../utils/errors.js';
import { Delivery } from '../models/Delivery.model.js';
import type { DeliveryProvider } from './delivery.types.js';
import { splitText } from './telegram.delivery.js';
import { logger } from '../utils/logger.js';
export interface DeliveryLedger {
  delivered(briefingId: string, channel: 'text' | 'voice', part: number): Promise<boolean>;
  begin(briefingId: string, channel: 'text' | 'voice', part: number): Promise<void>;
  finish(
    briefingId: string,
    channel: 'text' | 'voice',
    part: number,
    messageId: string,
  ): Promise<void>;
  fail(briefingId: string, channel: 'text' | 'voice', part: number, code?: string): Promise<void>;
}
export class MongoDeliveryLedger implements DeliveryLedger {
  private key(briefingId: string, channel: 'text' | 'voice', part: number) {
    return { briefingId, channel, part };
  }
  async delivered(id: string, channel: 'text' | 'voice', part: number) {
    return Boolean(await Delivery.exists({ ...this.key(id, channel, part), status: 'delivered' }));
  }
  async begin(id: string, channel: 'text' | 'voice', part: number) {
    await Delivery.updateOne(
      this.key(id, channel, part),
      {
        $set: { status: 'sending' },
        $inc: { attempts: 1 },
        $push: { attemptLog: { $each: [{ at: new Date(), status: 'sending' }], $slice: -50 } },
      },
      { upsert: true },
    );
  }
  async finish(id: string, channel: 'text' | 'voice', part: number, messageId: string) {
    await Delivery.updateOne(this.key(id, channel, part), {
      $set: { status: 'delivered', providerMessageId: messageId, deliveredAt: new Date() },
      $push: { attemptLog: { $each: [{ at: new Date(), status: 'delivered' }], $slice: -50 } },
    });
  }
  async fail(
    id: string,
    channel: 'text' | 'voice',
    part: number,
    code = 'DELIVERY_FAILED_OR_UNCONFIRMED',
  ) {
    await Delivery.updateOne(this.key(id, channel, part), {
      $set: { status: 'failed', lastError: code },
      $push: {
        attemptLog: {
          $each: [{ at: new Date(), status: 'failed', errorCode: code }],
          $slice: -50,
        },
      },
    });
  }
}
export class DeliveryService {
  constructor(
    private readonly provider: DeliveryProvider,
    private readonly ledger: DeliveryLedger,
  ) {}
  private async send(
    id: string,
    channel: 'text' | 'voice',
    part: number,
    send: () => Promise<string>,
  ) {
    if (await this.ledger.delivered(id, channel, part)) return;
    await this.ledger.begin(id, channel, part);
    logger.info({ briefingId: id, channel, part }, 'Delivery attempt started');
    try {
      await this.ledger.finish(id, channel, part, await send());
      logger.info({ briefingId: id, channel, part }, 'Delivery confirmed');
    } catch (error) {
      const status = errorInfo(error).status;
      await this.ledger.fail(
        id,
        channel,
        part,
        status ? `DELIVERY_FAILED_OR_UNCONFIRMED_HTTP_${status}` : 'DELIVERY_FAILED_OR_UNCONFIRMED',
      );
      logger.warn(
        { briefingId: id, channel, part, error: errorInfo(error) },
        'Delivery failed or unconfirmed',
      );
      throw error;
    }
  }
  async text(id: string, chatId: number, text: string) {
    const parts = splitText(text);
    for (const [part, value] of parts.entries())
      await this.send(id, 'text', part, () => this.provider.sendText(chatId, value));
  }
  voiceConfirmed(id: string) {
    return this.ledger.delivered(id, 'voice', 0);
  }
  async voice(id: string, chatId: number, audio: Buffer) {
    await this.send(id, 'voice', 0, () => this.provider.sendVoice(chatId, audio));
  }
}
