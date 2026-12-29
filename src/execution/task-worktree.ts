import { existsSync } from 'node:fs';
import { lstat, unlink } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { HOME_REPO_PATH, type TaskRepo, type TaskRow } from '../db/schema.js';
import { GitError } from '../domain/errors.js';
import { isMissingPath } from '../error-handling.js';
import { forEachYielding } from '../reliability/yield.js';
import { detectChildRepos } from '../repository/child-repos.js';
import { Git, type RemoveWorktreeOptions } from './git.js';
import { withRepoLock } from './repo-lock.js';
import { assertTraceable } from './unsaved-clones.js';

export interface ChildWorktree {
  path: string;
  repoDir: string;
  worktreeDir: string;
}

export type RecordedChildWorktree = ChildWorktree & Pick<TaskRepo, 'baseBranch' | 'baseOid'>;

/** Retrying cannot help: an operator has to fix the Child Repo first. */
export class ChildRepoUnusable extends Error {
  constructor(path: string, detail: string) {
    super(`Child Repo ${path}: ${detail}`);
    this.name = 'ChildRepoUnusable';
  }
}

/** Without its own `.git`, git would silently answer for the enclosing Home Repo. */
export function assertOwnRepo(path: string, dir: string): void {
  if (path !== HOME_REPO_PATH && !existsSync(join(dir, '.git'))) throw new ChildRepoUnusable(path, `${dir} is no longer a git repository`);
}

export async function namingChildRepo<T>(path: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof GitError && path !== HOME_REPO_PATH) throw new GitError(`Child Repo ${path}: ${error.message}`, error.stderr);
    throw error;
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
export async function unlinkSymlinks(worktreePath: string, childPath: string): Promise<void> {
  let current = worktreePath;
  for (const name of childPath.split('/')) {
    current = join(current, name);
    const entry = await lstat(current).catch((error: unknown) => {
      if (isMissingPath(error)) return null;
      throw error;
    });
    if (entry === null) return;
    if (entry.isSymbolicLink()) return unlink(current);
  }
}

export function ensureChildWorktree({ repoDir, worktreeDir }: ChildWorktree, branch: string, base: string | null): Promise<WorktreeAdded> {
  return withRepoLock(repoDir, async () => {
    await assertTraceable(worktreeDir);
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
    await namingChildRepo(path, async () => {
      const added = await ensureChildWorktree(child, branch, baseBranch);
      if (added === 'from-base' || added === 'from-existing-branch') await onAdded(child, added);
      ready.push({ ...child, baseBranch });
    });
  }
  return ready;
}

/** A Child Repo that is also a Workspace lists its worktrees inside the Home Repo's Task worktrees, but they belong to those Tasks. */
export function belongsToHomeRepoTask(worktreesDir: string, path: string, listed: readonly { path: string }[]): boolean {
  const root = resolve(worktreesDir);
  const [name = '', ...inside] = relative(root, resolve(path)).split(sep);
  return /^task-\d+$/.test(name) && inside.length > 0 && !listed.some((worktree) => resolve(worktree.path) === join(root, name));
}

export async function childRepoPaths(homeDir: string): Promise<string[]> {
  return (await detectChildRepos(homeDir)).map(({ path }) => path);
}

export function presentChildWorktrees(homeDir: string, worktreePath: string, paths: readonly string[]): ChildWorktree[] {
  return paths.map((path) => childWorktree(homeDir, worktreePath, path)).filter(({ worktreeDir }) => existsSync(join(worktreeDir, '.git')));
}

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

/** The Home Repo's worktree goes last, so an interrupted removal is still listed and can be retried. */
export function removeTaskWorktree(homeDir: string, worktreePath: string): Promise<void> {
  return withRepoLock(homeDir, async () => {
    await Git.assertRemovable(homeDir, worktreePath);
    await removeChildWorktrees(worktreePath, await childWorktreesOf(homeDir, worktreePath));
    await Git.removeWorktree(homeDir, worktreePath);
  });
}

export interface RetireTaskWorktreeOptions extends RemoveWorktreeOptions {
  unmergedBranches?: UnmergedBranches;
  onBranchKept?: (path: string) => void;
}

/**
 * Unless `unmergedBranches` is `delete`, a Child Repo branch with commits no other branch has is kept; `keep` extends that to the Home Repo.
 * Rejects with `WorktreeKeptError` on unsaved work or an operator's lock, unless `discardClones`.
 */
export function retireTaskWorktree(
  homeDir: string,
  worktreePath: string,
  branch: string | null,
  beforeRemove: () => Promise<boolean>,
  { unmergedBranches = 'keep-in-children', onBranchKept, discardClones = false }: RetireTaskWorktreeOptions = {},
): Promise<boolean> {
  return withRepoLock(homeDir, async () => {
    if (!(await beforeRemove())) return false;
    if (!discardClones) await Git.assertRemovable(homeDir, worktreePath);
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

export const TaskWorktreeGit = {
  ...Git,
  childRepoPaths,
  ensureChildWorktree,
  removeWorktreeAndDeleteBranch: retireTaskWorktree,
};
