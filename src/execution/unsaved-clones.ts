import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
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

/**
 * Repositories inside `worktreePath` with commits on no remote, stashes or
 * uncommitted files. Only a `.git` directory marks one: Harmonic's own
 * worktrees and submodules have a `.git` file. Anything that cannot be read is
 * reported rather than skipped, so a caller never deletes work it could not see.
 */
export async function findUnsavedClones(worktreePath: string, runGit: RunGit): Promise<UnsavedClone[]> {
  if (!existsSync(worktreePath)) return [];
  let clones: string[];
  try {
    clones = await findClones(worktreePath);
  } catch {
    return [{ path: '.', reason: 'could not be searched for clones' }];
  }
  const unsaved: UnsavedClone[] = [];
  await forEachYielding(clones, async (clone) => {
    const reason = await unsavedReason(clone, runGit).catch(() => 'git could not read it');
    if (reason !== null) unsaved.push({ path: relative(worktreePath, clone), reason });
  });
  return unsaved;
}

async function findClones(worktreePath: string): Promise<string[]> {
  const args = [worktreePath, '-type', 'd', '(', '-name', 'node_modules', '-prune', '-o', '-name', '.git', '-print0', '-prune', ')'];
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
  return stdout
    .split('\0')
    .filter((gitDir) => gitDir !== '' && existsSync(join(gitDir, 'objects')))
    .map((gitDir) => dirname(gitDir))
    .sort();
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
