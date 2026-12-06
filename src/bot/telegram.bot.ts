import type { Command } from '../conversation/session.service.js';
import { Telegraf } from 'telegraf';
import type { Env } from '../config/env.js';
import { ownerAuth, type Actor } from './middleware/owner-auth.middleware.js';
import { Preference } from '../models/Preference.model.js';
import { logger } from '../utils/logger.js';
import { splitText } from '../delivery/telegram.delivery.js';
import { AppError, errorInfo } from '../utils/errors.js';
export interface BotServices {
  status(): Promise<string>;
  brief(updateId: number): Promise<void>;
  session(cmd: Command, actor: Actor, id: number): Promise<string>;
  chat(text: string, actor: Actor, id: number): Promise<string>;
  gmailLink?(): Promise<string>;
}
const HELP =
  'Chief — your private assistant\n/new — start a fresh session\n/end — close the session\n/session — show session status\n/start — initialize\n/brief — request a briefing\n/status — sources, monitoring and next automatic briefing\n/help — commands\n/connect_gmail — authorize your configured Gmail account\nAsk a question in plain text. Tools are read-only. Voice briefings use an AI-generated voice.';
export function createBot(env: Env, services: BotServices) {
  const bot = new Telegraf(env.TELEGRAM_BOT_TOKEN, { handlerTimeout: env.LLM_TIMEOUT_MS + 30000 });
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
  for (const command of ['new', 'end', 'session'] as const) {
    bot.command(command, async (ctx) =>
      ctx.reply(
        await services.session(
          command,
          { userId: ctx.from.id, chatId: ctx.chat.id, chatType: ctx.chat.type },
          ctx.message.message_id,
        ),
      ),
    );
  }
  bot.on('text', async (ctx) => {
    const answer = await services.chat(
      ctx.message.text.slice(0, 8000),
      {
        userId: ctx.from.id,
        chatId: ctx.chat.id,
        chatType: ctx.chat.type,
      },
      ctx.message.message_id,
    );
    await ctx.reply(answer.slice(0, 4000));
  });
  bot.catch(async (error, ctx) => {
    logger.error({ error: errorInfo(error), component: 'telegram' }, 'Telegram request failed');
    try {
      const issue = error instanceof AppError ? error.code : undefined;
      const message =
        issue === 'LLM_TOOLS_UNSUPPORTED'
          ? 'The selected reasoning model does not support the required conversation tools.'
          : issue === 'LLM_MODEL_OR_REQUEST_UNSUPPORTED'
            ? 'The configured provider rejected the model or the requested feature. Check your reasoning configuration.'
            : issue === 'LLM_LOCAL_MODEL_REQUIRED'
              ? 'Choose an installed local Ollama chat model with tool support.'
              : 'That request could not be completed. Please try again shortly.';
      await ctx.reply(message);
    } catch (replyError) {
      logger.warn({ error: errorInfo(replyError) }, 'Could not send error response');
    }
  });
  return bot;
}
