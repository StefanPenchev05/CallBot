import { createHmac, timingSafeEqual } from 'node:crypto';
import { Router, raw } from 'express';
import { z } from 'zod';
import type { EventRepository } from '../../events/event.repository.js';
import { WebhookReceipt } from '../../models/WebhookReceipt.model.js';
import {
  issueSchema,
  commentSchema,
  runSchema,
  deploymentSchema,
  deploymentStatusSchema,
} from './github.types.js';
import { issueEvent, commentEvent, runEvent, deploymentEvent } from './github.service.js';
import type { NewEvent } from '../../events/event.types.js';
export function verifyGitHubSignature(body: Buffer, signature: string | undefined, secret: string) {
  if (!secret || !signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}
export function githubRouter(
  secret: string,
  repositories: string[],
  events: Pick<EventRepository, 'ingest'>,
) {
  const router = Router();
  router.post('/', raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    if (
      !Buffer.isBuffer(req.body) ||
      !verifyGitHubSignature(req.body, req.get('x-hub-signature-256'), secret)
    ) {
      res.sendStatus(401);
      return;
    }
    const deliveryId = z
      .string()
      .regex(/^[A-Za-z0-9-]{1,100}$/)
      .parse(req.get('x-github-delivery'));
    if (await WebhookReceipt.exists({ deliveryId })) {
      res.sendStatus(200);
      return;
    }
    const data = z
      .object({ repository: z.object({ full_name: z.string() }) })
      .passthrough()
      .parse(JSON.parse(req.body.toString('utf8')) as unknown);
    const repo = data.repository.full_name.toLowerCase();
    if (!repositories.includes(repo)) {
      res.sendStatus(403);
      return;
    }
    let event: NewEvent | undefined;
    switch (req.get('x-github-event')) {
      case 'issues':
        event = issueEvent(repo, issueSchema.parse(data.issue));
        break;
      case 'pull_request':
        event = issueEvent(repo, { ...issueSchema.parse(data.pull_request), pull_request: true });
        break;
      case 'issue_comment':
        event = commentEvent(repo, commentSchema.parse(data.comment));
        break;
      case 'workflow_run': {
        const run = runSchema.parse(data.workflow_run);
        if (run.status === 'completed') event = runEvent(repo, run);
        break;
      }
      case 'deployment':
        event = deploymentEvent(repo, deploymentSchema.parse(data.deployment));
        break;
      case 'deployment_status':
        event = deploymentEvent(
          repo,
          deploymentSchema.parse(data.deployment),
          deploymentStatusSchema.parse(data.deployment_status),
        );
        break;
    }
    if (event) await events.ingest(event);
    // Record delivery only after durable event ingestion. Replays remain safe after a crash.
    await WebhookReceipt.updateOne(
      { deliveryId },
      { $setOnInsert: { deliveryId } },
      { upsert: true },
    );
    res.sendStatus(202);
  });
  return router;
}
