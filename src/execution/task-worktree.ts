import { existsSync } from 'node:fs';
import { lstat, unlink } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { HOME_REPO_PATH, type TaskRepo, type TaskRow } from '../db/schema.js';
import { GitError } from '../domain/errors.js';
import { forEachYielding } from '../reliability/yield.js';
import { detectChildRepos } from '../repository/child-repos.js';
import { Git, type RemoveWorktreeOptions } from './git.js';
import { withRepoLock } from './repo-lock.js';
import { assertNotOrphaned, WorktreeKeptError } from './unsaved-clones.js';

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

/** A symlink on the way to a Child Repo's worktree would send git and `rm` to the live clone or to another Task's worktree. */
async function unlinkSymlinks(worktreePath: string, childPath: string): Promise<void> {
  let current = worktreePath;
  for (const name of childPath.split('/')) {
    current = join(current, name);
    const entry = await lstat(current).catch(() => null);
    if (entry === null) return;
    if (entry.isSymbolicLink()) return unlink(current);
  }
}

/** A null `base` never cuts the branch. */
export function ensureChildWorktree({ repoDir, worktreeDir }: ChildWorktree, branch: string, base: string | null): Promise<WorktreeAdded> {
  return withRepoLock(repoDir, async () => {
    await assertNotOrphaned(worktreeDir);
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
export async function ensureChildWorktrees<C extends RecordedChildWorktree>(
  children: readonly C[],
  worktreePath: string,
  branch: string,
  onAdded: (child: C, added: Exclude<WorktreeAdded, 'already-there' | 'no-branch'>) => Promise<void>,
): Promise<(C & { baseBranch: string })[]> {
  const ready: (C & { baseBranch: string })[] = [];
  await forEachYielding(children, ({ path }) => unlinkSymlinks(worktreePath, path));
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
      ready.push({ ...child, baseBranch });
    } catch (error) {
      if (error instanceof GitError) throw new GitError(`Child Repo ${path}: ${error.message}`, error.stderr);
      throw error;
    }
  }
  return ready;
}

/** Whether `path` is a Child Repo's worktree inside a Task worktree: a Child Repo that is also a Workspace lists it, but it belongs to the Home Repo's Task. */
export function isInsideTaskWorktree(worktreesDir: string, path: string): boolean {
  const [name = '', ...inside] = relative(resolve(worktreesDir), resolve(path)).split(sep);
  return /^task-\d+$/.test(name) && inside.length > 0;
}

export async function childRepoPaths(homeDir: string): Promise<string[]> {
  return (await detectChildRepos(homeDir)).map(({ path }) => path);
}

/** The Child Repos of `paths` that have something checked out inside `worktreePath`. */
export function presentChildWorktrees(homeDir: string, worktreePath: string, paths: readonly string[]): ChildWorktree[] {
  return paths.map((path) => childWorktree(homeDir, worktreePath, path)).filter(({ worktreeDir }) => existsSync(join(worktreeDir, '.git')));
}

/** What happens to a Task branch with commits no other branch has: delete it, keep it in Child Repos only, or keep it everywhere. */
export type UnmergedBranches = 'delete' | 'keep-in-children' | 'keep';

const hasUnmergedCommits = async (repoDir: string, branch: string): Promise<boolean> => (await Git.commitsOnlyOn(repoDir, branch)) > 0;

async function removeChildWorktrees(worktreePath: string, children: readonly ChildWorktree[]): Promise<void> {
  await forEachYielding(children, async ({ path, repoDir, worktreeDir }) => {
    await unlinkSymlinks(worktreePath, path);
    await Git.removeRegisteredWorktree(repoDir, worktreeDir);
  });
}

async function childWorktreesOf(homeDir: string, worktreePath: string): Promise<ChildWorktree[]> {
  return (await childRepoPaths(homeDir)).map((path) => childWorktree(homeDir, worktreePath, path));
}

async function assertNoUnsavedClones(worktreePath: string): Promise<void> {
  const clones = await Git.unsavedClones(worktreePath);
  if (clones.length > 0) throw new WorktreeKeptError(worktreePath, clones);
}

/** Removes a Task worktree and the Child Repo worktrees inside it. The Home Repo's goes last, so an interrupted removal is still listed and can be retried. */
export function removeTaskWorktree(homeDir: string, worktreePath: string): Promise<void> {
  return withRepoLock(homeDir, async () => {
    await assertNoUnsavedClones(worktreePath);
    await removeChildWorktrees(worktreePath, await childWorktreesOf(homeDir, worktreePath));
    await Git.removeWorktree(homeDir, worktreePath);
  });
}

export interface RetireTaskWorktreeOptions extends RemoveWorktreeOptions {
  unmergedBranches?: UnmergedBranches;
  onBranchKept?: (path: string) => void;
}

/** {@link removeTaskWorktree}, then the Task's branch in every repo. Resolves false when `beforeRemove` declines. */
export function retireTaskWorktree(
  homeDir: string,
  worktreePath: string,
  branch: string | null,
  beforeRemove: () => Promise<boolean>,
  { unmergedBranches = 'keep-in-children', onBranchKept, discardClones = false }: RetireTaskWorktreeOptions = {},
): Promise<boolean> {
  return withRepoLock(homeDir, async () => {
    if (!(await beforeRemove())) return false;
    if (!discardClones) await assertNoUnsavedClones(worktreePath);
    const children = await childWorktreesOf(homeDir, worktreePath);
    await removeChildWorktrees(worktreePath, children);
    const childBranch = `harmonic/${basename(worktreePath)}`;
    await forEachYielding(children, async ({ path, repoDir }) => {
      if (!(await Git.branchExists(repoDir, childBranch))) return;
      if (unmergedBranches !== 'delete' && (await hasUnmergedCommits(repoDir, childBranch))) onBranchKept?.(path);
      else await Git.deleteBranch(repoDir, childBranch);
    });
    const keepHome = branch !== null && unmergedBranches === 'keep' && (await Git.branchExists(homeDir, branch)) && (await hasUnmergedCommits(homeDir, branch));
    if (keepHome) onBranchKept?.(HOME_REPO_PATH);
    return Git.removeWorktreeAndDeleteBranch(homeDir, worktreePath, keepHome ? null : branch, async () => true, { discardClones });
  });
}

/** {@link Git}, with a Task worktree and the Child Repo worktrees inside it created and removed as one. */
export const TaskWorktreeGit = {
  ...Git,
  childRepoPaths,
  ensureChildWorktree,
  removeWorktreeAndDeleteBranch: retireTaskWorktree,
};
