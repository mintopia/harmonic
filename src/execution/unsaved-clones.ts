import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { forEachYielding } from '../reliability/yield.js';

const execFileAsync = promisify(execFile);

const FIND_TIMEOUT_MS = 60_000;

/** A repository inside a worktree whose work would be lost with it. */
export interface UnsavedClone {
  /** Relative to the worktree; `.` when the worktree itself could not be searched. */
  path: string;
  reason: string;
}

/** Thrown instead of removing a worktree that holds an {@link UnsavedClone}. */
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

const ORPHANED = 'the repository it is a worktree of has moved, been replaced or been deleted';

/** Includes worktrees whose commits or edits the repository they belong to would not keep. */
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
    const reason = await unsavedReasonOf(clone, runGit);
    if (reason !== null) unsaved.push({ path: relative(worktreePath, clone.dir) || '.', reason });
  });
  return unsaved;
}

interface FoundClone {
  dir: string;
  kind: 'clone' | 'worktree' | 'orphaned-worktree';
}

function unsavedReasonOf({ dir, kind }: FoundClone, runGit: RunGit): Promise<string | null> {
  switch (kind) {
    case 'clone':
      return unsavedReason(dir, runGit).catch(() => 'git could not read it');
    case 'worktree':
      return detachedCommits(dir, runGit).catch(() => null);
    case 'orphaned-worktree':
      return Promise.resolve(ORPHANED);
  }
}

/** Commits made on a detached HEAD become unreachable once the worktree goes. */
async function detachedCommits(dir: string, runGit: RunGit): Promise<string | null> {
  const count = Number(await runGit(dir, 'rev-list', '--count', 'HEAD', '--not', '--branches', '--remotes', '--tags'));
  return count === 0 ? null : `${count} ${count === 1 ? 'commit' : 'commits'} on no branch`;
}

const WORKTREE_GIT_DIR = /^gitdir: (.+\/worktrees\/[^/]+)$/;

/** Null for a submodule or a damaged file. */
async function worktreeKind(gitFile: string): Promise<'worktree' | 'orphaned-worktree' | null> {
  const gitDir = WORKTREE_GIT_DIR.exec((await readFile(gitFile, 'utf8')).trim())?.[1];
  if (gitDir === undefined) return null;
  return existsSync(resolve(dirname(gitFile), gitDir)) ? 'worktree' : 'orphaned-worktree';
}

/** Rejects with {@link WorktreeKeptError} when `dir` is a worktree its repository no longer knows, so its edits cannot be checked. */
export async function assertNotOrphaned(dir: string): Promise<void> {
  const gitFile = join(dir, '.git');
  const isWorktree = await stat(gitFile).then((s) => s.isFile(), () => false);
  if (isWorktree && (await worktreeKind(gitFile)) === 'orphaned-worktree') throw new WorktreeKeptError(dir, [{ path: '.', reason: ORPHANED }]);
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
      const kind = await worktreeKind(path);
      if (kind === 'worktree' || (kind === 'orphaned-worktree' && dir !== worktreePath)) found.push({ dir, kind });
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
