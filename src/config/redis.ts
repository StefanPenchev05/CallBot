import { Redis } from 'ioredis';
import { logger } from '../utils/logger.js';
export function createRedis(url: string, worker = false) {
  const redis = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: worker ? null : 1,
    enableOfflineQueue: worker,
    connectTimeout: 5000,
  });
  redis.on('error', () => logger.error({ component: 'redis' }, 'Redis connection error'));
  return redis;
}
export async function redisReady(redis: Redis) {
  if (redis.status !== 'ready') return false;
  try {
    return (await redis.ping()) === 'PONG';
  } catch {
    return false;
  }
}
