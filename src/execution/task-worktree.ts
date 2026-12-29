import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { HOME_REPO_PATH, type TaskRepo, type TaskRow } from '../db/schema.js';
import { GitError } from '../domain/errors.js';
import { forEachYielding } from '../reliability/yield.js';
import { detectChildRepos } from '../repository/child-repos.js';
import { Git, type RemoveWorktreeOptions } from './git.js';
import { withRepoLock } from './repo-lock.js';
import { WorktreeKeptError } from './unsaved-clones.js';

/** Where a Child Repo lives, and where a Task worktree checks it out. */
export interface ChildWorktree {
  path: string;
  repoDir: string;
  worktreeDir: string;
}

export type RecordedChildWorktree = ChildWorktree & Pick<TaskRepo, 'baseBranch' | 'baseOid'>;

/** A Task cannot start because of the state of one of its Child Repos; an operator has to fix it. */
export class ChildRepoUnusable extends Error {
  constructor(path: string, detail: string) {
    super(`Child Repo ${path}: ${detail}`);
    this.name = 'ChildRepoUnusable';
  }
}

export function childWorktree(homeDir: string, worktreePath: string, path: string): ChildWorktree {
  return { path, repoDir: join(homeDir, path), worktreeDir: join(worktreePath, path) };
}

export function recordedChildWorktrees(task: Pick<TaskRow, 'workingDir' | 'repos'>, worktreePath: string): RecordedChildWorktree[] {
  return (task.repos ?? [])
    .filter(({ path }) => path !== HOME_REPO_PATH)
    .map(({ path, baseBranch, baseOid }) => ({ ...childWorktree(task.workingDir, worktreePath, path), baseBranch, baseOid }));
}

export type WorktreeAdded = 'already-there' | 'from-existing-branch' | 'from-base' | 'no-branch';

/** Converges on a usable worktree of `child` on `branch`, whatever an interrupted earlier call left. A null `base` never cuts the branch. */
export function ensureChildWorktree({ repoDir, worktreeDir }: ChildWorktree, branch: string, base: string | null): Promise<WorktreeAdded> {
  return withRepoLock(repoDir, async () => {
    if ((await Git.clearUnusableWorktree(repoDir, worktreeDir)) === 'usable') return 'already-there';
    if (await Git.branchExists(repoDir, branch)) {
      await Git.addWorktreeCheckout(repoDir, worktreeDir, branch);
      return 'from-existing-branch';
    }
    if (base === null) return 'no-branch';
    await Git.addWorktree(repoDir, worktreeDir, branch, base);
    return 'from-base';
  });
}

/** Creates every recorded Child Repo's worktree inside the Home Repo's one at `worktreePath`. */
export async function ensureChildWorktrees(
  children: readonly RecordedChildWorktree[],
  worktreePath: string,
  branch: string,
  onAdded: (child: RecordedChildWorktree, added: Exclude<WorktreeAdded, 'already-there' | 'no-branch'>) => Promise<void>,
): Promise<void> {
  // The trailing slash matters: a directory-only ignore rule does not match a bare path that is not on disk yet.
  const ignored = await Git.ignoredPaths(worktreePath, children.map(({ path }) => `${path}/`));
  for (const child of children) {
    const { path, repoDir, worktreeDir, baseBranch } = child;
    if (!existsSync(repoDir)) throw new ChildRepoUnusable(path, `${repoDir} no longer exists`);
    if (!ignored.has(`${path}/`) && !existsSync(join(worktreeDir, '.git'))) throw new ChildRepoUnusable(path, `the Task's branch does not gitignore it. Commit the ignore rule to the Home Repo's base branch, then retry`);
    if (baseBranch === null) throw new ChildRepoUnusable(path, 'it had no branch checked out when the Task started');
    if (!(await Git.branchExists(repoDir, baseBranch))) throw new ChildRepoUnusable(path, `its base branch ${baseBranch} no longer exists`);
    try {
      const added = await ensureChildWorktree(child, branch, baseBranch);
      if (added === 'from-base' || added === 'from-existing-branch') await onAdded(child, added);
    } catch (error) {
      if (error instanceof GitError) throw new GitError(`Child Repo ${path}: ${error.message}`, error.stderr);
      throw error;
    }
  }
}

export async function childRepoPaths(homeDir: string): Promise<string[]> {
  return (await detectChildRepos(homeDir)).map(({ path }) => path);
}

/** The Child Repos of `paths` that have something checked out inside `worktreePath`. */
export function presentChildWorktrees(homeDir: string, worktreePath: string, paths: readonly string[]): ChildWorktree[] {
  return paths.map((path) => childWorktree(homeDir, worktreePath, path)).filter(({ worktreeDir }) => existsSync(join(worktreeDir, '.git')));
}

type ChildBranches = 'keep' | 'delete-merged' | 'delete';

async function removeChildWorktrees(homeDir: string, worktreePath: string, branches: ChildBranches): Promise<string[]> {
  const branch = `harmonic/${basename(worktreePath)}`;
  const keptBranches: string[] = [];
  await forEachYielding(await childRepoPaths(homeDir), async (path) => {
    const child = childWorktree(homeDir, worktreePath, path);
    await withRepoLock(child.repoDir, async () => {
      await Git.removeRegisteredWorktree(child.repoDir, child.worktreeDir);
      if (branches === 'keep' || !(await Git.branchExists(child.repoDir, branch))) return;
      if (branches === 'delete-merged' && (await Git.commitsOnlyOn(child.repoDir, branch)) > 0) keptBranches.push(path);
      else await Git.deleteBranch(child.repoDir, branch);
    });
  });
  return keptBranches;
}

async function assertNoUnsavedClones(worktreePath: string, { discardClones = false }: RemoveWorktreeOptions = {}): Promise<void> {
  if (discardClones) return;
  const clones = await Git.unsavedClones(worktreePath);
  if (clones.length > 0) throw new WorktreeKeptError(worktreePath, clones);
}

/** {@link Git.removeWorktree} for a Task worktree and the Child Repo worktrees inside it. The Home Repo's goes last, so an interrupted removal is still listed and can be retried. */
export async function removeTaskWorktree(homeDir: string, worktreePath: string): Promise<void> {
  await assertNoUnsavedClones(worktreePath);
  await removeChildWorktrees(homeDir, worktreePath, 'keep');
  await Git.removeWorktree(homeDir, worktreePath);
}

export interface RetireTaskWorktreeOptions extends RemoveWorktreeOptions {
  /** Delete Child Repo branches even when their commits are on no other branch. */
  discardChildCommits?: boolean;
  onChildBranchKept?: (path: string) => void;
}

/** {@link Git.removeWorktreeAndDeleteBranch} for a Task worktree and the Child Repo worktrees inside it. */
export async function retireTaskWorktree(
  homeDir: string,
  worktreePath: string,
  branch: string | null,
  beforeRemove: () => Promise<boolean>,
  { discardChildCommits = false, onChildBranchKept, ...options }: RetireTaskWorktreeOptions = {},
): Promise<boolean> {
  if (!(await beforeRemove())) return false;
  await assertNoUnsavedClones(worktreePath, options);
  const kept = await removeChildWorktrees(homeDir, worktreePath, discardChildCommits ? 'delete' : 'delete-merged');
  for (const path of kept) onChildBranchKept?.(path);
  return Git.removeWorktreeAndDeleteBranch(homeDir, worktreePath, branch, async () => true, options);
}

/** {@link Git}, with a Task worktree and the Child Repo worktrees inside it created and removed as one. */
export const TaskWorktreeGit = {
  ...Git,
  childRepoPaths,
  ensureChildWorktree,
  removeWorktreeAndDeleteBranch: retireTaskWorktree,
};
