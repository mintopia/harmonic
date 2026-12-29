import { join } from 'node:path';
import { z } from 'zod';
import { DomainError } from '../domain/errors.js';
import { gitStatusEntrySchema, readGitStatus } from '../domain/git-status.js';
import { Git } from '../execution/git.js';
import { forEachYielding } from '../reliability/yield.js';
import { detectChildRepos, groupPathsByRepo, WORKING_DIRECTORY, type DetectedChildRepo } from './child-repos.js';

export const repoPathSchema = z
  .string()
  .meta({ example: 'services/api', description: "A Child Repo's path relative to the Working Directory; empty for the Home Repo." });

export const workspaceGitStatusSchema = z.object({
  repos: z
    .array(z.object({ path: repoPathSchema, branch: z.string().nullable().describe('The checked-out branch; null when HEAD is detached.') }))
    .describe("The Home Repo first, then every usable Child Repo sorted by path."),
  entries: z.array(gitStatusEntrySchema.extend({ repo: repoPathSchema })).describe('Changed paths across every repo, relative to the Working Directory.'),
});
export type WorkspaceGitStatus = z.infer<typeof workspaceGitStatusSchema>;

const isUsable = (repo: DetectedChildRepo): boolean => repo.problems.length === 0;

export async function readWorkspaceGitStatus(workingDir: string, childRepos?: readonly DetectedChildRepo[]): Promise<WorkspaceGitStatus> {
  const usable = (childRepos ?? (await detectChildRepos(workingDir))).filter(isUsable);
  const status: WorkspaceGitStatus = { repos: [], entries: [] };
  await forEachYielding([WORKING_DIRECTORY, ...usable.map(({ path }) => path)], async (repo) => {
    const { branch, entries } = await readGitStatus(join(workingDir, repo));
    status.repos.push({ path: repo, branch });
    for (const entry of entries) status.entries.push({ ...entry, path: repo === WORKING_DIRECTORY ? entry.path : `${repo}/${entry.path}`, repo });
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
