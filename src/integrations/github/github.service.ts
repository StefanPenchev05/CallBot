import type { z } from 'zod';
import type { NewEvent } from '../../events/event.types.js';
import type { EventRepository } from '../../events/event.repository.js';
import { Integration } from '../../models/Integration.model.js';
import type { GitHubClient } from './github.client.js';
import type {
  issueSchema,
  commentSchema,
  runSchema,
  deploymentSchema,
  deploymentStatusSchema,
} from './github.types.js';
export function issueEvent(repo: string, i: z.infer<typeof issueSchema>): NewEvent {
  const kind = i.pull_request ? 'pull_request' : 'issue';
  return {
    source: 'github',
    sourceEventId: `${repo}:${kind}:${i.number}:${i.updated_at}`,
    type: `github.${kind}`,
    title: `${repo} #${i.number}: ${i.title}`,
    description: (i.body ?? '').slice(0, 2000),
    occurredAt: new Date(i.updated_at),
    priority: 'medium',
    metadata: { repository: repo, number: i.number, state: i.state },
  };
}
export function commentEvent(repo: string, c: z.infer<typeof commentSchema>): NewEvent {
  return {
    source: 'github',
    sourceEventId: `${repo}:comment:${c.id}:${c.updated_at}`,
    type: 'github.comment',
    title: `${repo}: issue comment`,
    description: (c.body ?? '').slice(0, 2000),
    occurredAt: new Date(c.updated_at),
    priority: 'low',
    metadata: { repository: repo },
  };
}
export function runEvent(repo: string, r: z.infer<typeof runSchema>): NewEvent {
  return {
    source: 'github',
    sourceEventId: `${repo}:run:${r.id}:${r.run_attempt ?? 1}:${r.updated_at}`,
    type: 'github.workflow',
    title: `${repo}: ${r.name ?? 'Workflow'} ${r.conclusion ?? 'unknown'}`,
    description: `Completed workflow result: ${r.conclusion ?? 'unknown'}`,
    occurredAt: new Date(r.updated_at),
    priority: ['failure', 'timed_out', 'action_required'].includes(r.conclusion ?? '')
      ? 'high'
      : 'low',
    metadata: { repository: repo, conclusion: r.conclusion },
  };
}
export function deploymentEvent(
  repo: string,
  d: z.infer<typeof deploymentSchema>,
  s?: z.infer<typeof deploymentStatusSchema> | null,
): NewEvent {
  return {
    source: 'github',
    sourceEventId: s ? `${repo}:deployment-status:${s.id}` : `${repo}:deployment:${d.id}`,
    type: s ? 'github.deployment_status' : 'github.deployment',
    title: `${repo}: deployment to ${d.environment} (${s?.state ?? 'requested'})`,
    description: (s?.description ?? d.description ?? '').slice(0, 2000),
    occurredAt: new Date(s?.created_at ?? d.created_at),
    priority: s && ['error', 'failure'].includes(s.state) ? 'high' : 'medium',
    metadata: {
      repository: repo,
      deploymentId: d.id,
      environment: d.environment,
      state: s?.state ?? 'requested',
    },
  };
}
export async function syncGitHub(client: GitHubClient, events: Pick<EventRepository, 'ingest'>) {
  const started = new Date();
  const integration = await Integration.findOne({ key: 'github' }).lean();
  const since = new Date(
    (integration?.lastSyncedAt?.getTime() ?? started.getTime() - 7 * 86_400_000) - 60_000,
  ).toISOString();
  try {
    for (const repo of client.repositories) {
      for (const i of await client.syncIssues(repo, since))
        await events.ingest(issueEvent(repo, i));
      for (const c of await client.syncComments(repo, since))
        await events.ingest(commentEvent(repo, c));
      for (const r of await client.syncRuns(repo)) await events.ingest(runEvent(repo, r));
      for (const d of await client.deployments(repo, 20)) {
        await events.ingest(deploymentEvent(repo, d));
        if (d.latestStatus) await events.ingest(deploymentEvent(repo, d, d.latestStatus));
      }
    }
    await Integration.updateOne(
      { key: 'github' },
      {
        $set: {
          source: 'github',
          status: 'connected',
          lastSyncedAt: started,
          lastAttemptAt: started,
        },
        $unset: { errorCode: 1 },
      },
      { upsert: true },
    );
  } catch (error) {
    await Integration.updateOne(
      { key: 'github' },
      {
        $set: {
          source: 'github',
          status: 'error',
          errorCode: 'GITHUB_SYNC_FAILED',
          lastAttemptAt: started,
        },
      },
      { upsert: true },
    );
    throw error;
  }
}
