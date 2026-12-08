import express from 'express';
import type { Redis } from 'ioredis';
import { AppError } from '../utils/errors.js';
import type { Reminders } from './service.js';

export function remindersRouter(service: Reminders, redis: Redis, prefix: string) {
  const router = express.Router();
  const script =
    "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n";
  async function limit(key: string, max: number) {
    const count = Number(await redis.eval(script, 1, prefix + ':reminders:rate:' + key));
    if (count > max) throw new AppError('RATE_LIMITED', 429);
  }
  router.post(
    '/:deviceId/snapshots',
    async (req, res, next) => {
      // A local TLS reverse proxy is the only supported remote entry point.
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
        res.sendStatus(403);
        return;
      }
      await limit('all', 120);
      const device = await service.authenticate(
        req.params.deviceId,
        req.get('authorization') ?? '',
      );
      await limit('device:' + device.id, 12);
      if (!req.is('application/json')) {
        res.sendStatus(415);
        return;
      }
      res.locals.device = device;
      next();
    },
    express.json({ limit: '256kb', inflate: false }),
    async (req, res) => {
      res.json(await service.upload(res.locals.device, req.body));
    },
  );
  const errors: express.ErrorRequestHandler = (err, _req, res, _next) => {
    const status =
      err instanceof AppError
        ? err.status
        : err?.type === 'entity.too.large'
          ? 413
          : err instanceof SyntaxError
            ? 400
            : err?.type === 'encoding.unsupported'
              ? 415
              : 503;
    res.status(status).json({ error: err instanceof AppError ? err.code : 'UPLOAD_REJECTED' });
  };
  router.use(errors);
  return router;
}
