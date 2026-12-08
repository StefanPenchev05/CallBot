import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import { Notice, Dispatch, type Notifications } from './notifications.js';
import type { EventBridge } from './bridge.js';
import { logger } from '../utils/logger.js';
export async function startNotificationWorker(
  prefix: string,
  redis: ConnectionOptions,
  workerRedis: ConnectionOptions,
  service: Notifications,
  bridge: EventBridge,
) {
  await Promise.all([Notice.init(), Dispatch.init()]);
  const noticeQueue = new Queue('callbot-notifications', {
    connection: redis,
    prefix,
    defaultJobOptions: { removeOnComplete: 10, removeOnFail: 10 },
  });
  await noticeQueue.setGlobalConcurrency(1);
  await noticeQueue.upsertJobScheduler('recover', { every: 2000 }, { name: 'dispatch', data: {} });
  const noticeWorker = new Worker(
    noticeQueue.name,
    async () => {
      await service.tick();
      await bridge.forwardLate(service);
      await bridge.recoverPublication();
    },
    { connection: workerRedis, prefix },
  );
  noticeWorker.on('error', () => logger.error('Notification worker unavailable'));
  noticeWorker.on('failed', () => logger.warn('Notification processing deferred'));
  return async () => {
    await noticeWorker.close();
    await noticeQueue.close();
  };
}
