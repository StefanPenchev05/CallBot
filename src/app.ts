import { timingSafeEqual } from 'node:crypto';
import express, { type ErrorRequestHandler, type Router } from 'express';
import { z } from 'zod';
import { AppError, errorInfo } from './utils/errors.js';
import { logger } from './utils/logger.js';
export interface AppDependencies {
  ready(): Promise<boolean>;
  dotRouter?:Router;
  remindersRouter?: Router;
  githubRouter?: Router;
  oauthRouter?: Router;
  telegram?: { secret: string; handle(update: unknown): Promise<void> };
}
export function secureEqual(actual: string, expected: string) {
  return (
    Buffer.byteLength(actual) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
  );
}
export function createApp(deps: AppDependencies) {
  const app = express();
  app.disable('x-powered-by');
  app.get('/health/live', (_req, res) => {
    res.json({ status: 'live' });
  });
  app.get('/health/ready', async (_req, res) => {
    const ready = await deps.ready().catch(() => false);
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'unavailable' });
  });
  if(deps.dotRouter)app.use(deps.dotRouter);
  if (deps.remindersRouter) app.use('/ingest/reminders', deps.remindersRouter);
  if (deps.githubRouter) app.use('/webhooks/github', deps.githubRouter);
  if (deps.oauthRouter) app.use('/oauth/google', deps.oauthRouter);
  if (deps.telegram) {
    const telegram = deps.telegram;
    app.post(
      '/webhooks/telegram',
      (req, res, next) => {
        if (!secureEqual(req.get('x-telegram-bot-api-secret-token') ?? '', telegram.secret)) {
          res.sendStatus(403);
          return;
        }
        next();
      },
      express.json({ limit: '256kb' }),
      async (req, res) => {
        const update = z.object({ update_id: z.number().int() }).passthrough().parse(req.body);
        await telegram.handle(update);
        res.sendStatus(200);
      },
    );
  }
  const handler: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    logger.error({ error: errorInfo(error) }, 'HTTP request failed');
    res
      .status(
        error instanceof AppError
          ? error.status
          : error instanceof z.ZodError || error instanceof SyntaxError
            ? 400
            : 500,
      )
      .json({ error: 'Request could not be completed' });
  };
  app.use(handler);
  return app;
}
