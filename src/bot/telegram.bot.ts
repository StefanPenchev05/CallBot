import { Telegraf } from 'telegraf';
import type { Env } from '../config/env.js';
import { ownerAuth, type Actor } from './middleware/owner-auth.middleware.js';
import { Preference } from '../models/Preference.model.js';
import { logger } from '../utils/logger.js';
import { splitText } from '../delivery/telegram.delivery.js';
import { errorInfo } from '../utils/errors.js';
export interface BotServices {
  status(): Promise<string>;
  brief(updateId: number): Promise<void>;
  chat(text: string, actor: Actor): Promise<string>;
  gmailLink?(): Promise<string>;
}
const HELP =
  'CallBot — your private assistant\n/start — initialize\n/brief — request a briefing\n/status — sources, monitoring and next automatic briefing\n/help — commands\n/connect_gmail — authorize your configured Gmail account\nAsk a question in plain text. Tools are read-only. Voice briefings use an AI-generated voice.';
export function createBot(env: Env, services: BotServices) {
  const bot = new Telegraf(env.TELEGRAM_BOT_TOKEN, { handlerTimeout: 120_000 });
  bot.use(ownerAuth(env.TELEGRAM_OWNER_ID));
  bot.start(async (ctx) => {
    await Preference.updateOne(
      { ownerId: env.TELEGRAM_OWNER_ID },
      {
        $set: {
          chatId: ctx.chat.id,
          timezone: env.USER_TIMEZONE,
          voiceEnabled: env.ENABLE_VOICE_BRIEFINGS,
        },
      },
      { upsert: true },
    );
    await ctx.reply(HELP);
  });
  bot.help((ctx) => ctx.reply(HELP));
  bot.command('status', async (ctx) => {
    for (const part of splitText(await services.status())) await ctx.reply(part);
  });
  bot.command('brief', async (ctx) => {
    if (!(await Preference.exists({ ownerId: env.TELEGRAM_OWNER_ID }))) {
      await ctx.reply('Please send /start first.');
      return;
    }
    await services.brief(ctx.update.update_id);
    await ctx.reply('Your briefing is queued. I will send it here when ready.');
  });
  bot.command('connect_gmail', async (ctx) => {
    await ctx.reply(services.gmailLink ? await services.gmailLink() : 'Gmail is disabled.', {
      link_preview_options: { is_disabled: true },
    });
  });
  bot.on('text', async (ctx) => {
    const answer = await services.chat(ctx.message.text.slice(0, 8000), {
      userId: ctx.from.id,
      chatId: ctx.chat.id,
      chatType: ctx.chat.type,
    });
    await ctx.reply(answer.slice(0, 4000));
  });
  bot.catch(async (error, ctx) => {
    logger.error({ error: errorInfo(error), component: 'telegram' }, 'Telegram request failed');
    try {
      await ctx.reply('That request could not be completed. Please try again shortly.');
    } catch (replyError) {
      logger.warn({ error: errorInfo(replyError) }, 'Could not send error response');
    }
  });
  return bot;
}
