import { join } from 'node:path';
import { z } from 'zod';
import { DomainError, GitError } from '../domain/errors.js';
import { gitStatusEntrySchema, readGitStatus } from '../domain/git-status.js';
import { Git } from '../execution/git.js';
import { logger } from '../logger.js';
import { forEachYielding } from '../reliability/yield.js';
import { detectChildRepos, groupPathsByRepo, WORKING_DIRECTORY, type DetectedChildRepo } from './child-repos.js';

export const repoPathSchema = z
  .string()
  .meta({ example: 'services/api', description: "A Child Repo's path relative to the Working Directory; empty for the Home Repo." });

const repoGitStateSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('read'), path: repoPathSchema, branch: z.string().nullable().describe('The checked-out branch; null when HEAD is detached.') }),
  z.object({ state: z.literal('failed'), path: repoPathSchema, error: z.string().describe("Why git could not read this repo's status.") }),
]);

type RepoGitState = z.infer<typeof repoGitStateSchema>;

export const workspaceGitStatusSchema = z.object({
  repos: z
    .array(repoGitStateSchema)
    .describe('The Home Repo first, then every usable Child Repo sorted by path. A repo git cannot read is `failed` and has no entries.'),
  entries: z.array(gitStatusEntrySchema.extend({ repo: repoPathSchema })).describe('Changed paths across every readable repo, relative to the Working Directory.'),
});
export type WorkspaceGitStatus = z.infer<typeof workspaceGitStatusSchema>;

const isUsable = (repo: DetectedChildRepo): boolean => repo.problems.length === 0;

async function readRepoStatus(workingDir: string, repo: string): Promise<{ repo: RepoGitState; entries: WorkspaceGitStatus['entries'] }> {
  try {
    const { branch, entries } = await readGitStatus(join(workingDir, repo));
    return {
      repo: { state: 'read', path: repo, branch },
      entries: entries.map((entry) => ({ ...entry, path: repo === WORKING_DIRECTORY ? entry.path : `${repo}/${entry.path}`, repo })),
    };
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    logger.warn('repo git status failed', { workingDir, repo, error: err.message });
    return { repo: { state: 'failed', path: repo, error: err.message }, entries: [] };
  }
}

export async function readWorkspaceGitStatus(workingDir: string, knownChildRepos?: readonly DetectedChildRepo[]): Promise<WorkspaceGitStatus> {
  const home = await readRepoStatus(workingDir, WORKING_DIRECTORY);
  const status: WorkspaceGitStatus = { repos: [home.repo], entries: home.entries };
  let childRepos = knownChildRepos;
  try {
    childRepos ??= await detectChildRepos(workingDir);
  } catch (err) {
    const failureAlreadyReported = home.repo.state === 'failed';
    if (failureAlreadyReported) return status;
    throw err;
  }
  await forEachYielding(childRepos.filter(isUsable), async ({ path }) => {
    const child = await readRepoStatus(workingDir, path);
    status.repos.push(child.repo);
    for (const entry of child.entries) status.entries.push(entry);
  });
  return status;
}

export async function workspaceFileDiff(workingDir: string, path: string): Promise<string> {
  const [owned] = await groupPathsByRepo(workingDir, [path]);
  return owned ? Git.workspaceDiff(owned.repoDir, owned.repoRelativePaths[0]) : '';
}

export async function applyToOwningRepos(workingDir: string, paths: readonly string[], action: (repoDir: string, paths: string[]) => Promise<void>): Promise<void> {
  for (const owned of await groupPathsByRepo(workingDir, paths)) await action(owned.repoDir, owned.repoRelativePaths);
}

export async function commitInRepo(workingDir: string, repo: string, message: string): Promise<void> {
  if (repo !== WORKING_DIRECTORY && !(await detectChildRepos(workingDir)).some((child) => child.path === repo && isUsable(child))) {
    throw new DomainError('validation', `"${repo}" is not a usable Child Repo of this Workspace`);
  }
  await Git.commit(join(workingDir, repo), message);
}
