import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { HOME_REPO_PATH, type TaskRepo } from '../db/schema.js';
import type { EpicBranchStep } from '../domain/epic-merge-events.js';
import { errorMessage } from '../error-handling.js';
import { forEachYielding } from '../reliability/yield.js';
import { trackerRef, type TrackerRef } from '../tracker/ref.js';
import { Git } from './git.js';
import { withRepoLock } from './repo-lock.js';
import { childRepoPaths, childWorktree, type RecordedChildWorktree } from './task-worktree.js';

/** The integration branch Harmonic cuts for an Epic, keyed by its tracker ref. */
export function integrationBranchName(epicRef: TrackerRef): string {
  return `epic/${epicRef}`;
}

/** The inverse of {@link integrationBranchName}, or `null` for a non-Epic branch. */
export function parseIntegrationBranch(name: string | null | undefined): TrackerRef | null {
  if (!name) return null;
  const match = /^epic\/([A-Za-z0-9._-]+)$/.exec(name);
  const ref = match?.[1];
  return ref && ref !== '.' && ref !== '..' ? trackerRef(ref) : null;
}

export interface EpicRepo {
  path: string;
  dir: string;
  /** The branch checked out there, which the Epic branch is cut from and merges into; null on a detached HEAD. */
  baseBranch: string | null;
}

/** Child Repos the Epic reaches. The branch itself is the record, so one switched off since it was cut still counts. */
export async function epicChildRepos(homeDir: string, epicRef: TrackerRef, childPaths?: readonly string[]): Promise<EpicRepo[]> {
  const branch = integrationBranchName(epicRef);
  const repos: EpicRepo[] = [];
  await forEachYielding(childPaths ?? (await childRepoPaths(homeDir)), async (path) => {
    const dir = join(homeDir, path);
    if (existsSync(join(dir, '.git')) && (await Git.branchExists(dir, branch))) repos.push({ path, dir, baseBranch: await Git.symbolicBranch(dir) });
  });
  return repos;
}

export async function epicChildWorktrees(homeDir: string, epicRef: TrackerRef, worktreePath: string): Promise<RecordedChildWorktree[]> {
  const branch = integrationBranchName(epicRef);
  return (await epicChildRepos(homeDir, epicRef)).map(({ path }) => ({ ...childWorktree(homeDir, worktreePath, path), baseBranch: branch, baseOid: null }));
}

/** On a detached HEAD there is no base to compare with, so the branch counts as unmerged only when nothing else holds its commits. */
export async function hasUnmergedEpicWork({ dir, baseBranch }: EpicRepo, branch: string): Promise<boolean> {
  return baseBranch === null ? (await Git.commitsOnlyOn(dir, branch)) > 0 : !(await Git.isAncestor(dir, baseBranch, branch));
}

type RecordBranchStep = (step: EpicBranchStep) => Promise<void> | void;

/** A no-op on an unborn or detached HEAD, which has no base branch to cut from. */
export async function ensureChildEpicBranch(homeDir: string, path: string, branch: string, record: RecordBranchStep): Promise<void> {
  const dir = join(homeDir, path);
  const cut = await withRepoLock(dir, async (): Promise<EpicBranchStep | null> => {
    if (await Git.branchExists(dir, branch)) return null;
    const oid = await Git.headOid(dir);
    const fromBranch = await Git.symbolicBranch(dir);
    if (oid === null || fromBranch === null) return null;
    try {
      await Git.createBranch(dir, branch, oid);
      return { step: 'branch-created', branch, fromBranch, oid, repo: path };
    } catch (error) {
      await record({ step: 'branch-create-failed', branch, fromBranch, error: errorMessage(error), repo: path });
      throw error;
    }
  });
  if (cut) await record(cut);
}

export async function retireChildEpicBranches(homeDir: string, epicRef: TrackerRef, onRetired: (repo: EpicRepo) => Promise<void>, onError: (repo: EpicRepo, error: unknown) => void): Promise<void> {
  const branch = integrationBranchName(epicRef);
  await forEachYielding(await epicChildRepos(homeDir, epicRef), async (repo) => {
    try {
      const retired = await withRepoLock(repo.dir, async () => {
        if ((await Git.branchCheckedOutAt(repo.dir, branch)) !== null || (await hasUnmergedEpicWork(repo, branch))) return false;
        await Git.deleteBranch(repo.dir, branch);
        return true;
      });
      if (retired) await onRetired(repo);
    } catch (error) {
      onError(repo, error);
    }
  });
}

/** The repo set a workflow run spans, or null when the Epic is in the Home Repo alone. */
export async function epicTaskRepos(homeDir: string, homeBase: string, children: readonly EpicRepo[]): Promise<TaskRepo[] | null> {
  if (children.length === 0) return null;
  const repos: TaskRepo[] = [];
  await forEachYielding([{ path: HOME_REPO_PATH, dir: homeDir, baseBranch: homeBase }, ...children], async ({ path, dir, baseBranch }) => {
    if (baseBranch !== null) repos.push({ path, baseBranch, baseOid: await Git.revParse(dir, baseBranch) });
  });
  return repos;
}
