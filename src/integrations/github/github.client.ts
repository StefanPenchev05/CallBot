import { z } from 'zod';
import { AppError } from '../../utils/errors.js';
import { mapBounded } from '../../utils/async.js';
import { readJson } from '../../utils/http.js';
import {
  issueSchema,
  deploymentSchema,
  deploymentStatusSchema,
  runSchema,
  commentSchema,
} from './github.types.js';
export class GitHubClient {
  constructor(
    private readonly token: string,
    readonly repositories: string[],
    private readonly fetcher = fetch,
  ) {}
  assertRepository(repo: string) {
    if (!this.repositories.includes(repo.toLowerCase()))
      throw new AppError('REPOSITORY_NOT_ALLOWED', 403);
  }
  private async get(repo: string, path: string, query: Record<string, string> = {}) {
    this.assertRepository(repo);
    const url = new URL(`https://api.github.com/repos/${repo}/${path}`);
    url.search = new URLSearchParams(query).toString();
    return readJson(
      await this.fetcher(url, {
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'CallBot',
        },
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      }),
    );
  }
  private async pages<T>(
    repo: string,
    path: string,
    schema: z.ZodType<T>,
    query: Record<string, string> = {},
    container?: string,
  ) {
    const result: T[] = [];
    for (let page = 1; page <= 10; page++) {
      const raw = await this.get(repo, path, { ...query, per_page: '100', page: String(page) });
      const data = container ? z.record(z.string(), z.unknown()).parse(raw)[container] : raw;
      const values = z.array(schema).parse(data);
      result.push(...values);
      if (values.length < 100) return result;
    }
    throw new AppError('GITHUB_PAGINATION_LIMIT'); // Never advance the sync cursor after truncation.
  }
  async issues(repo: string, limit: number) {
    const data = z.array(issueSchema).parse(
      await this.get(repo, 'issues', {
        state: 'all',
        sort: 'updated',
        direction: 'desc',
        per_page: String(limit),
      }),
    );
    return data.map((i) => ({
      number: i.number,
      title: i.title.slice(0, 300),
      body: (i.body ?? '').slice(0, 2000),
      state: i.state,
      updatedAt: i.updated_at,
      kind: i.pull_request ? 'pull_request' : 'issue',
    }));
  }
  async issue(repo: string, number: number) {
    const i = issueSchema.parse(await this.get(repo, `issues/${number}`));
    return {
      number: i.number,
      title: i.title.slice(0, 300),
      body: (i.body ?? '').slice(0, 6000),
      state: i.state,
      updatedAt: i.updated_at,
    };
  }
  syncIssues(repo: string, since: string) {
    return this.pages(repo, 'issues', issueSchema, {
      state: 'all',
      sort: 'updated',
      direction: 'asc',
      since,
    });
  }
  syncComments(repo: string, since: string) {
    return this.pages(repo, 'issues/comments', commentSchema, {
      sort: 'updated',
      direction: 'asc',
      since,
    });
  }
  syncRuns(repo: string) {
    return this.pages(
      repo,
      'actions/runs',
      runSchema,
      { status: 'completed', created: `>=${new Date(Date.now() - 7 * 86_400_000).toISOString()}` },
      'workflow_runs',
    );
  }
  async deployments(repo: string, limit: number) {
    const data = z
      .array(deploymentSchema)
      .parse(await this.get(repo, 'deployments', { per_page: String(limit) }));
    return mapBounded(data, 4, async (d) => {
      const statuses = z
        .array(deploymentStatusSchema)
        .parse(await this.get(repo, `deployments/${d.id}/statuses`, { per_page: '1' }));
      return {
        ...d,
        description: (d.description ?? '').slice(0, 1000),
        latestStatus: statuses[0] ?? null,
      };
    });
  }
}
