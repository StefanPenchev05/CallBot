import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import type { Update } from 'telegraf/types';
import type { Env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { errorInfo } from '../utils/errors.js';
import { BRIEFING_SCHEDULER_ID } from './schedule.service.js';
export const jobOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5000 },
  removeOnComplete: { age: 7 * 86400, count: 1000 },
  removeOnFail: { age: 30 * 86400, count: 1000 },
};
export function createQueues(connection: ConnectionOptions, prefix = 'bull') {
  const queues = {
    briefing: new Queue('callbot-briefings', { connection, prefix, defaultJobOptions: jobOptions }),
    sync: new Queue('callbot-sync', { connection, prefix, defaultJobOptions: jobOptions }),
    monitoring: new Queue('callbot-monitoring', {
      connection,
      prefix,
      defaultJobOptions: jobOptions,
    }),
    telegram: new Queue<Update>('callbot-telegram', {
      connection,
      prefix,
      defaultJobOptions: jobOptions,
    }),
  };
  for (const queue of Object.values(queues))
    queue.on('error', (error) =>
      logger.error({ queue: queue.name, error: errorInfo(error) }, 'Queue error'),
    );
  return queues;
}
export type Queues = ReturnType<typeof createQueues>;
export async function scheduleJobs(
  queues: Queues,
  env: Pick<Env, 'BRIEFING_INTERVAL_HOURS' | 'SYNC_INTERVAL_MINUTES' | 'MONITOR_INTERVAL_SECONDS'>,
) {
  for (const queue of Object.values(queues)) await queue.setGlobalConcurrency(1);
  await queues.briefing.upsertJobScheduler(
    BRIEFING_SCHEDULER_ID,
    { every: env.BRIEFING_INTERVAL_HOURS * 3600_000 },
    { name: 'briefing', data: {}, opts: jobOptions },
  );
  await queues.sync.upsertJobScheduler(
    'source-sync-v1',
    { every: env.SYNC_INTERVAL_MINUTES * 60_000 },
    { name: 'sync', data: {}, opts: jobOptions },
  );
  await queues.monitoring.upsertJobScheduler(
    'health-check-v1',
    { every: env.MONITOR_INTERVAL_SECONDS * 1000 },
    { name: 'monitor', data: {}, opts: jobOptions },
  );
}
export function createWorkers(
  connection: ConnectionOptions,
  jobs: {
    briefing(jobId: string): Promise<void>;
    sync(): Promise<void>;
    monitoring(): Promise<void>;
    telegram(update: Update): Promise<void>;
  },
  prefix = 'bull',
) {
  const workers = [
    new Worker<Update>(
      'callbot-telegram',
      async (job) => {
        await jobs.telegram(job.data);
        // Retain the update ID for duplicate suppression, not the private message payload.
        await job.updateData({ update_id: job.data.update_id } as Update);
      },
      { connection, prefix, concurrency: 1, lockDuration: 300_000 },
    ),
    new Worker('callbot-briefings', async (job) => jobs.briefing(job.id!), {
      connection,
      prefix,
      concurrency: 1,
      lockDuration: 300_000,
    }),
    new Worker('callbot-sync', async () => jobs.sync(), {
      connection,
      prefix,
      concurrency: 1,
      lockDuration: 300_000,
    }),
    new Worker('callbot-monitoring', async () => jobs.monitoring(), {
      connection,
      prefix,
      concurrency: 1,
      lockDuration: 300_000,
    }),
  ];
  for (const worker of workers) {
    worker.on('active', (job) =>
      logger.info(
        { queue: worker.name, jobId: job.id, attempt: job.attemptsMade + 1 },
        'Background job started',
      ),
    );
    worker.on('completed', (job) =>
      logger.info({ queue: worker.name, jobId: job.id }, 'Background job completed'),
    );
    worker.on('failed', (job, error) =>
      logger.error(
        { queue: worker.name, jobId: job?.id, error: errorInfo(error) },
        'Background job failed',
      ),
    );
    worker.on('error', (error) =>
      logger.error({ queue: worker.name, error: errorInfo(error) }, 'Worker error'),
    );
  }
  return workers;
}
