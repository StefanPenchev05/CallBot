import type { Queue } from 'bullmq';
import { AppError } from '../utils/errors.js';

export const BRIEFING_SCHEDULER_ID = 'owner-briefing-v1';

export async function describeBriefingSchedule(queue: Queue, timezone: string) {
  const scheduler = await queue.getJobScheduler(BRIEFING_SCHEDULER_ID);
  if (!scheduler?.next) return 'Automatic briefings: scheduler not registered.';
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    dateStyle: 'medium',
    timeStyle: 'long',
  }).format(new Date(scheduler.next));
  const paused = await queue.isPaused();
  return `Automatic briefings: every ${(scheduler.every ?? 0) / 3600_000} hours.\nNext scheduled briefing: ${time} (${timezone}).\nQueue: ${paused ? 'paused; delivery will wait for resume' : 'active; requires a running backend and /start'}.`;
}

// Promote the existing scheduler-produced job, rather than creating a manual briefing
// or changing its repeat interval. BullMQ schedules its successor when this job starts.
export async function triggerScheduledBriefing(queue: Queue) {
  if (!(await queue.getJobScheduler(BRIEFING_SCHEDULER_ID)))
    throw new AppError('SCHEDULER_NOT_REGISTERED');
  if (await queue.isPaused()) throw new AppError('BRIEFING_QUEUE_PAUSED');
  const jobs = await queue.getJobs(['delayed', 'waiting', 'active'], 0, 100);
  const job = jobs.find((candidate) => candidate.repeatJobKey === BRIEFING_SCHEDULER_ID);
  if (!job) throw new AppError('SCHEDULED_JOB_NOT_FOUND');
  if ((await job.getState()) === 'delayed') await job.promote();
  return job.id!;
}
