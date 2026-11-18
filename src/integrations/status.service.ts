import type { Env } from '../config/env.js';
import { Integration } from '../models/Integration.model.js';
import type { SourceStatus } from '../events/event.types.js';
export async function sourceStatuses(env: Env): Promise<SourceStatus[]> {
  const records = await Integration.find().lean();
  const status = (source: string, enabled: boolean, ageMs: number): SourceStatus => {
    const record = records.find((i) => i.key === source);
    const fresh = record?.lastSyncedAt && Date.now() - record.lastSyncedAt.getTime() < ageMs;
    return {
      source,
      status: !enabled
        ? 'disabled'
        : record?.status === 'error'
          ? 'error'
          : fresh
            ? 'connected'
            : 'unknown',
      lastSyncedAt: record?.lastSyncedAt?.toISOString() ?? null,
      detail: !enabled
        ? 'integration disabled'
        : record?.status === 'error'
          ? 'latest synchronization failed; last successful data may be stale'
          : !fresh
            ? 'not synchronized recently'
            : 'synchronized; events may be limited by the documented lookback',
    };
  };
  return [
    status('gmail', env.ENABLE_GMAIL, env.SYNC_INTERVAL_MINUTES * 180_000),
    status('github', env.ENABLE_GITHUB, env.SYNC_INTERVAL_MINUTES * 180_000),
    ...(env.MONITORED_APPLICATIONS.length
      ? env.MONITORED_APPLICATIONS.map((app) => {
          const state = records.find((i) => i.key === `monitoring:${app.id}`);
          const fresh =
            state?.lastAttemptAt &&
            Date.now() - state.lastAttemptAt.getTime() < env.MONITOR_INTERVAL_SECONDS * 3000;
          return {
            source: `monitoring:${app.id}`,
            status: !app.enabled
              ? ('disabled' as const)
              : fresh
                ? ('connected' as const)
                : ('unknown' as const),
            lastSyncedAt: state?.lastSyncedAt?.toISOString() ?? null,
            detail: fresh
              ? `${app.name}: ${String(state?.state.health ?? 'unknown')}; consecutive failures: ${Number(state?.state.failures ?? 0)}; last check ${state?.lastAttemptAt?.toISOString()}`
              : `${app.name}: never checked or stale; health unknown`,
          };
        })
      : [
          {
            source: 'monitoring',
            status: 'disabled' as const,
            lastSyncedAt: null,
            detail: 'no configured applications; health unknown',
          },
        ]),
  ];
}
