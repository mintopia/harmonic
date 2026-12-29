import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { CliRunner } from '../tracker/kind.js';
import { pullRequestUrlFromOutput, type PullRequest, type PullRequestForge, type RepositoryAdapter } from './adapter.js';

const execFileAsync = promisify(execFile);

const defaultGlab: CliRunner = async (args, cwd) => {
  const { stdout } = await execFileAsync('glab', args, { cwd, maxBuffer: 32 * 1024 * 1024 });
  return stdout;
};

const listSchema = z.array(
  z.object({
    web_url: z.string(),
    description: z.string().nullable(),
    source_project_id: z.number(),
    target_project_id: z.number(),
  }),
);

function mergeRequestIid(url: string): string {
  const match = /\/merge_requests\/(\d+)\/?$/.exec(new URL(url).pathname);
  if (!match) throw new Error(`Not a GitLab merge request URL: ${url}`);
  return match[1]!;
}

/** The GitLab Code Repository over ambient `glab` auth; `glab` infers host and project from the checkout's remote, so self-hosted works. */
export function gitlabRepository(repoRoot: string, run: CliRunner = defaultGlab): RepositoryAdapter {
  const pullRequests: PullRequestForge = {
    async findOpen({ branch, baseBranch }) {
      const stdout = await run(
        ['mr', 'list', '--source-branch', branch, '--target-branch', baseBranch, '--output', 'json', '--per-page', '100'],
        repoRoot,
      );
      if (stdout.trim() === '') return null;
      const found = listSchema.parse(JSON.parse(stdout)).find((mr) => mr.source_project_id === mr.target_project_id);
      return found ? { url: found.web_url, body: found.description ?? '' } : null;
    },

    async open({ branch, baseBranch, title, body }) {
      const stdout = await run(
        ['mr', 'create', '--source-branch', branch, '--target-branch', baseBranch, '--title', title, '--description', body, '--yes'],
        repoRoot,
      );
      const url = pullRequestUrlFromOutput(stdout);
      if (url === null) throw new Error('glab printed no merge request URL');
      return { url, body };
    },

    async setBody(pullRequest: PullRequest, body: string) {
      await run(['mr', 'update', mergeRequestIid(pullRequest.url), '--description', body, '--yes'], repoRoot);
    },
  };

  return {
    kind: 'gitlab',
    pullRequests,

    async verify() {
      try {
        await run(['repo', 'view'], repoRoot);
        return { ok: true };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
