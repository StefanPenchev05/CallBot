import { z } from 'zod';
import type { FunctionTool } from 'openai/resources/responses/responses';
import type { Actor } from '../../bot/middleware/owner-auth.middleware.js';
import { assertOwner } from '../../bot/middleware/owner-auth.middleware.js';
import type { Env } from '../../config/env.js';
import type { GitHubClient } from '../../integrations/github/github.client.js';
import type { GmailClient } from '../../integrations/gmail/gmail.client.js';
import type { SourceStatus } from '../../events/event.types.js';
import { AppError } from '../../utils/errors.js';
export interface RegisteredTool {
  definition: FunctionTool;
  execute(input: unknown, actor: Actor): Promise<unknown>;
}
function tool<T>(
  name: string,
  description: string,
  schema: z.ZodType<T>,
  ownerId: number,
  run: (args: T) => Promise<unknown>,
): RegisteredTool {
  const parameters = z.toJSONSchema(schema);
  delete parameters.$schema;
  return {
    definition: { type: 'function', name, description, parameters, strict: true },
    execute: async (input, actor) => {
      assertOwner(actor, ownerId);
      return run(schema.parse(input));
    },
  };
}
export function createToolRegistry(
  env: Env,
  services: {
    gmail(): Promise<Pick<GmailClient, 'recent' | 'thread'>>;
    github?: GitHubClient;
    statuses(): Promise<SourceStatus[]>;
  },
) {
  const limit = z.number().int().min(1).max(20);
  const repository = z
    .string()
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
    .max(200);
  const github = () => {
    if (!env.ENABLE_GITHUB || !services.github) throw new AppError('SOURCE_UNAVAILABLE');
    return services.github;
  };
  const gmail = () => {
    if (!env.ENABLE_GMAIL) throw new AppError('SOURCE_UNAVAILABLE');
    return services.gmail();
  };
  const owner = env.TELEGRAM_OWNER_ID;
  const tools = [
    tool(
      'get_recent_emails',
      'Read recent messages from the single configured Gmail account. unreadOnly selects current unread messages, not unreported events.',
      z.object({ limit, unreadOnly: z.boolean() }).strict(),
      owner,
      async (args) => (await gmail()).recent(args.limit, args.unreadOnly),
    ),
    tool(
      'get_email_thread',
      'Read bounded message metadata and snippets for a Gmail thread in the configured account. Full bodies and attachments are not retrieved.',
      z.object({ threadId: z.string().regex(/^[a-f0-9]{1,64}$/i) }).strict(),
      owner,
      async (args) => (await gmail()).thread(args.threadId),
    ),
    tool(
      'get_github_issues',
      'Read recent issues and pull requests in an allowed repository.',
      z.object({ repository, limit }).strict(),
      owner,
      async (args) => github().issues(args.repository.toLowerCase(), args.limit),
    ),
    tool(
      'get_github_issue',
      'Read one issue or pull request in an allowed repository.',
      z.object({ repository, number: z.number().int().positive().max(1_000_000_000) }).strict(),
      owner,
      async (args) => github().issue(args.repository.toLowerCase(), args.number),
    ),
    tool(
      'get_application_status',
      'Read the last health observations. Stale or absent checks mean unknown health. Use null for all configured applications.',
      z.object({ applicationId: z.string().max(64).nullable() }).strict(),
      owner,
      async (args) => {
        if (
          args.applicationId !== null &&
          !env.MONITORED_APPLICATIONS.some((a) => a.id === args.applicationId)
        )
          throw new AppError('APPLICATION_NOT_ALLOWED', 403);
        return (await services.statuses()).filter((s) =>
          args.applicationId === null
            ? s.source.startsWith('monitoring')
            : s.source === `monitoring:${args.applicationId}`,
        );
      },
    ),
    tool(
      'get_recent_deployments',
      'Read recent deployments and their latest reported status from an allowed repository.',
      z.object({ repository, limit }).strict(),
      owner,
      async (args) => github().deployments(args.repository.toLowerCase(), args.limit),
    ),
  ];
  return new Map(tools.map((t) => [t.definition.name, t]));
}
