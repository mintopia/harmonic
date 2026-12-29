import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { forEachYielding } from '../reliability/yield.js';

const execFileAsync = promisify(execFile);

const FIND_TIMEOUT_MS = 60_000;

export interface UnsavedClone {
  /** Relative to the worktree; `.` is the worktree itself. */
  path: string;
  reason: string;
}

export class WorktreeKeptError extends Error {
  constructor(
    worktreePath: string,
    readonly clones: readonly UnsavedClone[],
  ) {
    super(`kept ${worktreePath}: it holds unsaved work in ${describeClones(clones)}`);
    this.name = 'WorktreeKeptError';
  }
}

export function describeClones(clones: readonly UnsavedClone[]): string {
  return clones.map((clone) => `${clone.path} (${clone.reason})`).join(', ');
}

type RunGit = (cwd: string, ...args: string[]) => Promise<string>;

const lines = (output: string): string[] => output.split('\n').filter((line) => line !== '');

const counted = (count: number, singular: string, plural: string): string[] =>
  count === 0 ? [] : [`${count} ${count === 1 ? singular : plural}`];

const UNREADABLE = 'git could not read it';
const ORPHANED = 'the repository it is a worktree of has moved, been replaced or been deleted';

/** Reports clones with unsaved work, and linked worktrees that are locked, unreadable, orphaned or hold commits on no branch. */
export async function findUnsavedClones(worktreePath: string, runGit: RunGit): Promise<UnsavedClone[]> {
  if (!existsSync(worktreePath)) return [];
  let clones: FoundClone[];
  try {
    clones = await findClones(worktreePath);
  } catch {
    return [{ path: '.', reason: 'could not be searched for clones' }];
  }
  const unsaved: UnsavedClone[] = [];
  await forEachYielding(clones, async (clone) => {
    const reason = await unsavedReasonOf(clone, worktreePath, runGit);
    if (reason !== null) unsaved.push({ path: relative(worktreePath, clone.dir) || '.', reason });
  });
  return unsaved;
}

type LinkedWorktree = { kind: 'worktree'; gitDir: string } | { kind: 'orphaned-worktree' } | { kind: 'damaged-worktree' };
type FoundClone = { dir: string } & ({ kind: 'clone' } | LinkedWorktree);

async function unsavedReasonOf(clone: FoundClone, worktreePath: string, runGit: RunGit): Promise<string | null> {
  switch (clone.kind) {
    case 'clone':
      return unsavedReason(clone.dir, runGit).catch(() => UNREADABLE);
    case 'worktree':
      return worktreeReason(clone.dir, clone.gitDir, clone.dir !== worktreePath, runGit).catch(() => UNREADABLE);
    case 'orphaned-worktree':
      return ORPHANED;
    case 'damaged-worktree':
      return UNREADABLE;
  }
}

export const lockedReason = (lock: string): string => (lock === '' ? 'locked' : `locked: ${lock}`);

async function worktreeReason(dir: string, gitDir: string, nested: boolean, runGit: RunGit): Promise<string | null> {
  const lockFile = join(gitDir, 'locked');
  const lock = existsSync(lockFile) ? (await readFile(lockFile, 'utf8')).trim() : null;
  // Git holds this lock until `worktree add` finishes, so a killed one can have an unreadable HEAD but never any work.
  if (lock === 'initializing') return detachedCommits(dir, runGit).catch(() => null);
  if (lock !== null && nested) return lockedReason(lock);
  return detachedCommits(dir, runGit);
}

/** Commits made on a detached HEAD become unreachable once the worktree goes. */
async function detachedCommits(dir: string, runGit: RunGit): Promise<string | null> {
  const count = Number(await runGit(dir, 'rev-list', '--count', 'HEAD', '--not', '--branches', '--remotes', '--tags'));
  return count === 0 ? null : `${count} ${count === 1 ? 'commit' : 'commits'} on no branch`;
}

const WORKTREE_GIT_DIR = /\/worktrees\/[^/]+$/;

/** Null when the repository's data lives elsewhere, as a submodule's does, or when a killed `worktree add` left the file empty. */
async function linkedWorktree(gitFile: string): Promise<LinkedWorktree | null> {
  const content = (await readFile(gitFile, 'utf8')).trim();
  if (content === '') return null;
  const target = /^gitdir: (.+)$/.exec(content)?.[1];
  if (target === undefined) return { kind: 'damaged-worktree' };
  const gitDir = resolve(dirname(gitFile), target);
  if (WORKTREE_GIT_DIR.test(target)) return existsSync(gitDir) ? { kind: 'worktree', gitDir } : { kind: 'orphaned-worktree' };
  return existsSync(gitDir) ? null : { kind: 'damaged-worktree' };
}

/** Rejects with {@link WorktreeKeptError} when `dir` is a worktree that cannot be traced to its repository, so its edits cannot be checked. */
export async function assertTraceable(dir: string): Promise<void> {
  const gitFile = join(dir, '.git');
  if (!existsSync(gitFile) || !(await stat(gitFile)).isFile()) return;
  const linked = await linkedWorktree(gitFile);
  if (linked === null || linked.kind === 'worktree') return;
  throw new WorktreeKeptError(dir, [{ path: '.', reason: linked.kind === 'orphaned-worktree' ? ORPHANED : UNREADABLE }]);
}

async function findClones(worktreePath: string): Promise<FoundClone[]> {
  const args = [worktreePath, '(', '-name', 'node_modules', '-prune', '-o', '-name', '.git', '-print0', '-prune', ')'];
  const { stdout } = await execFileAsync('find', args, {
    maxBuffer: 10 * 1024 * 1024,
    timeout: FIND_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    env: { ...process.env, LC_ALL: 'C' },
  }).catch((error: { code?: unknown; stdout?: string; stderr?: string }) => {
    const vanished = error.code === 1 && lines(error.stderr ?? '').every((line) => line.endsWith('No such file or directory'));
    if (!vanished) throw error;
    return { stdout: error.stdout ?? '' };
  });
  const found: FoundClone[] = [];
  await forEachYielding(stdout.split('\0').filter((path) => path !== '').sort(), async (path) => {
    const dir = dirname(path);
    if (existsSync(join(path, 'objects'))) found.push({ dir, kind: 'clone' });
    else if ((await stat(path)).isFile()) {
      const linked = await linkedWorktree(path);
      if (linked !== null && (linked.kind === 'worktree' || dir !== worktreePath)) found.push({ dir, ...linked });
    }
  });
  return found;
}

async function unsavedReason(clone: string, runGit: RunGit): Promise<string | null> {
  // An explicit git dir stops git falling back to the enclosing worktree when the clone is broken.
  const git = (...args: string[]) => runGit(clone, '--git-dir=.git', ...args);
  const uncommitted = lines(await git('status', '--porcelain', '--untracked-files=all')).length;
  const stashes = lines(await git('stash', 'list')).length;
  const unpushed = await unpushedCommits(git);
  const parts = [
    ...counted(unpushed, 'unpushed commit', 'unpushed commits'),
    ...counted(stashes, 'stash', 'stashes'),
    ...counted(uncommitted, 'uncommitted file', 'uncommitted files'),
  ];
  return parts.length === 0 ? null : parts.join(', ');
}

async function unpushedCommits(git: (...args: string[]) => Promise<string>): Promise<number> {
  const head = await git('rev-parse', '--verify', '--quiet', 'HEAD').catch(() => null);
  // A clone of a tag has no remote-tracking ref for its commit; the reflog's clone entry shows it came from the remote.
  const clonedAt = head === null ? [] : lines(await git('log', '--walk-reflogs', '--grep-reflog=^clone: ', '--format=%H', 'HEAD'));
  const from = ['--branches', ...(head === null ? [] : [head])];
  return Number(await git('rev-list', '--count', ...from, '--not', '--remotes', ...clonedAt));
}
