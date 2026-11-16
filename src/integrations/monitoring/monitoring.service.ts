import dns from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import type { MonitoredApplication } from '../../config/env.js';
import { Integration } from '../../models/Integration.model.js';
import type { EventRepository } from '../../events/event.repository.js';
import type { NewEvent } from '../../events/event.types.js';
import { AppError } from '../../utils/errors.js';
export const observationSchema = z.object({
  health: z.enum(['unknown', 'healthy', 'unhealthy']).default('unknown'),
  failures: z.number().int().nonnegative().default(0),
  incidentId: z.string().nullish(),
  lastSuccessAt: z.string().nullish(),
  checkedAt: z.string().nullish(),
  latencyMs: z.number().nullish(),
  statusCode: z.number().nullish(),
  reason: z.string().nullish(),
});
export type Observation = z.infer<typeof observationSchema>;
export interface CheckResult {
  ok: boolean;
  latencyMs: number;
  statusCode?: number;
  reason?: string;
}
export function isPublicAddress(address: string) {
  try {
    return ipaddr.process(address).range() === 'unicast';
  } catch {
    return false;
  }
}
export async function checkHttp(app: MonitoredApplication): Promise<CheckResult> {
  const start = performance.now();
  const url = new URL(app.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new AppError('INVALID_MONITOR_TARGET');
  const signal = AbortSignal.timeout(app.timeoutMs);
  try {
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    // Validate every resolved address and pin the connection to a checked address.
    // No second DNS lookup and no redirects: avoids DNS rebinding and redirect SSRF.
    const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
      const abort = () => reject(new AppError('MONITOR_TIMEOUT'));
      signal.addEventListener('abort', abort, { once: true });
      dns.lookup(hostname, { all: true }).then(
        (v) => {
          signal.removeEventListener('abort', abort);
          resolve(v);
        },
        (e: unknown) => {
          signal.removeEventListener('abort', abort);
          reject(e);
        },
      );
    });
    if (
      !Array.isArray(addresses) ||
      !addresses.length ||
      (!app.allowPrivateNetwork && addresses.some((a) => !isPublicAddress(a.address)))
    )
      throw new AppError('MONITOR_TARGET_BLOCKED');
    const target = addresses[0]!;
    const statusCode = await new Promise<number>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? https : http).request(
        url,
        {
          method: 'GET',
          signal,
          agent: false,
          lookup: (_host, options, callback) => {
            if (typeof options === 'object' && options.all) callback(null, [target]);
            else callback(null, target.address, target.family);
          },
          headers: { 'User-Agent': 'CallBot-Health/1.0' },
        },
        (response) => {
          const status = response.statusCode ?? 0;
          response.destroy();
          resolve(status);
        },
      );
      request.once('error', reject);
      request.end();
    });
    return {
      ok: statusCode === app.expectedStatus,
      statusCode,
      latencyMs: Math.round(performance.now() - start),
      ...(statusCode !== app.expectedStatus ? { reason: 'UNEXPECTED_HTTP_STATUS' } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - start),
      reason: signal.aborted
        ? 'TIMEOUT'
        : error instanceof AppError
          ? error.code
          : 'CONNECTION_FAILED',
    };
  }
}
export function transition(
  app: MonitoredApplication,
  previous: Observation,
  result: CheckResult,
  now: Date,
): { state: Observation; event?: NewEvent } {
  const incidentId = result.ok
    ? undefined
    : previous.health === 'unhealthy'
      ? (previous.incidentId ?? now.toISOString())
      : now.toISOString();
  const state: Observation = {
    health: result.ok ? 'healthy' : 'unhealthy',
    failures: result.ok ? 0 : previous.failures + 1,
    incidentId,
    checkedAt: now.toISOString(),
    lastSuccessAt: result.ok ? now.toISOString() : previous.lastSuccessAt,
    latencyMs: result.latencyMs,
    statusCode: result.statusCode,
    reason: result.reason,
  };
  let type: string | undefined;
  if (!result.ok && previous.health !== 'unhealthy') type = 'incident';
  else if (!result.ok && state.failures === 3) type = 'repeated_failure';
  else if (result.ok && previous.health === 'unhealthy') type = 'recovery';
  if (!type) return { state };
  return {
    state,
    event: {
      source: 'monitoring',
      sourceEventId: `${app.id}:${type}:${incidentId ?? previous.incidentId}`,
      type: `monitoring.${type}`,
      title: `${app.name}: ${type.replaceAll('_', ' ')}`,
      description: result.ok
        ? 'HTTP health check recovered.'
        : `HTTP check failed (${result.reason ?? 'failure'}), consecutive failures: ${state.failures}.`,
      occurredAt: now,
      priority: result.ok ? 'medium' : 'high',
      metadata: {
        applicationId: app.id,
        statusCode: result.statusCode,
        latencyMs: result.latencyMs,
      },
    },
  };
}
export async function monitorApplications(
  apps: MonitoredApplication[],
  events: Pick<EventRepository, 'ingest'>,
  checker = checkHttp,
) {
  for (const app of apps.filter((a) => a.enabled)) {
    const key = `monitoring:${app.id}`;
    let record = await Integration.findOne({ key }).lean();
    // An outbox in the same document as the transition survives a crash between state and event writes.
    if (record?.state.pendingEvent) {
      await events.ingest(record.state.pendingEvent as NewEvent);
      await Integration.updateOne({ key }, { $unset: { 'state.pendingEvent': 1 } });
      record = await Integration.findOne({ key }).lean();
    }
    const previous = observationSchema.parse(record?.state ?? {});
    const now = new Date();
    const result = await checker(app);
    const { state, event } = transition(app, previous, result, now);
    await Integration.updateOne(
      { key },
      {
        $set: {
          source: 'monitoring',
          status: 'connected',
          lastAttemptAt: now,
          ...(result.ok ? { lastSyncedAt: now } : {}),
          state: { ...state, ...(event ? { pendingEvent: event } : {}) },
        },
      },
      { upsert: true },
    );
    if (event) {
      await events.ingest(event);
      await Integration.updateOne({ key }, { $unset: { 'state.pendingEvent': 1 } });
    }
  }
}
