import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { CliRunner } from '../tracker/kind.js';
import { pullRequestUrlFromOutput, type PullRequest, type PullRequestForge, type RepositoryAdapter } from './adapter.js';

const execFileAsync = promisify(execFile);

const defaultGh: CliRunner = async (args, cwd) => {
  const { stdout } = await execFileAsync('gh', args, { cwd, maxBuffer: 32 * 1024 * 1024 });
  return stdout;
};

const listSchema = z.array(z.object({ url: z.string(), body: z.string().nullable(), isCrossRepository: z.boolean() }));

function apiTarget(url: string): { hostname: string; path: string } {
  const { hostname, pathname } = new URL(url);
  const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/.exec(pathname);
  if (!match) throw new Error(`Not a GitHub pull request URL: ${url}`);
  return { hostname, path: `repos/${match[1]}/${match[2]}/pulls/${match[3]}` };
}

/** The GitHub Code Repository over ambient `gh` auth; `gh` infers the repo from the checkout's remote. */
export function githubRepository(repoRoot: string, run: CliRunner = defaultGh): RepositoryAdapter {
  const pullRequests: PullRequestForge = {
    async findOpen({ branch, baseBranch }) {
      const stdout = await run(
        ['pr', 'list', '--head', branch, '--base', baseBranch, '--state', 'open', '--json', 'url,body,isCrossRepository', '--limit', '100'],
        repoRoot,
      );
      const found = listSchema.parse(JSON.parse(stdout)).find((pr) => !pr.isCrossRepository);
      return found ? { url: found.url, body: found.body ?? '' } : null;
    },

    async open({ branch, baseBranch, title, body }) {
      const stdout = await run(['pr', 'create', '--head', branch, '--base', baseBranch, '--title', title, '--body', body], repoRoot);
      const url = pullRequestUrlFromOutput(stdout);
      if (url === null) throw new Error('gh printed no pull request URL');
      return { url, body };
    },

    async setBody(pullRequest: PullRequest, body: string) {
      const { hostname, path } = apiTarget(pullRequest.url);
      await run(['api', '--method', 'PATCH', '--hostname', hostname, path, '-f', `body=${body}`], repoRoot);
    },
  };

  return {
    kind: 'github',
    pullRequests,

    async verify() {
      try {
        await run(['repo', 'view', '--json', 'nameWithOwner'], repoRoot);
        return { ok: true };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
