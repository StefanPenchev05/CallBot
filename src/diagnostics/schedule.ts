import 'dotenv/config';
import mongoose from 'mongoose';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { parseEnv } from '../config/env.js';
import {
  describeBriefingSchedule,
  triggerScheduledBriefing,
} from '../scheduling/schedule.service.js';
import { Preference } from '../models/Preference.model.js';
import { AppError } from '../utils/errors.js';

async function main() {
  const flags = process.argv.slice(2);
  if (flags.length !== 1 || !['--status', '--run-now'].includes(flags[0]!)) {
    console.log('Usage: npm run schedule -- --status | --run-now');
    process.exitCode = 1;
    return;
  }
  // Diagnostics print only fixed messages, never raw provider/connection errors.
  process.env.DEBUG = '';
  const env = parseEnv(process.env);
  if (flags[0] === '--run-now' && env.NODE_ENV === 'production')
    throw new AppError('DEVELOPMENT_ONLY');
  const redis = new Redis(env.REDIS_URL, {
    lazyConnect: true,
    connectTimeout: 5000,
    commandTimeout: 5000,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  redis.on('error', () => {});
  let queue: Queue | undefined;
  try {
    await redis.connect();
    queue = new Queue('callbot-briefings', { connection: redis, prefix: env.QUEUE_PREFIX });
    queue.on('error', () => {});
    if (flags[0] === '--run-now') {
      await mongoose.connect(env.MONGODB_URI, { serverSelectionTimeoutMS: 5000, autoIndex: false });
      if (!(await Preference.exists({ ownerId: env.TELEGRAM_OWNER_ID })))
        throw new AppError('SEND_START_FIRST');
      await triggerScheduledBriefing(queue);
      console.log(
        'Scheduled job released for immediate execution. The running backend will generate and send a briefing to the configured owner. The repeat interval is unchanged. Check /status and delivery logs; queueing alone does not prove delivery.',
      );
    }
    console.log(await describeBriefingSchedule(queue, env.USER_TIMEZONE));
  } finally {
    await queue?.close();
    redis.disconnect();
    await mongoose.disconnect();
  }
}
void main().catch((error: unknown) => {
  const detail = error instanceof AppError ? error.code : 'CHECK_CONFIGURATION_AND_LOCAL_SERVICES';
  console.error(`Schedule command failed: ${detail}. No credential values were logged.`);
  process.exitCode = 1;
});
