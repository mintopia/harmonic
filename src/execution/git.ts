import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { access, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { Attributes } from '@opentelemetry/api';
import { withRepoLock } from './repo-lock.js';
import { startActiveChildOperation } from '../telemetry/operations.js';
import { forEachYielding } from '../reliability/yield.js';
import { logger } from '../logger.js';
import { GitError } from '../domain/errors.js';
import { errorMessage } from '../error-handling.js';
import { findUnsavedClones, lockedReason, WorktreeKeptError } from './unsaved-clones.js';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 120_000;

const DU_TIMEOUT_MS = 30_000;

// Background reads (`status` in every worktree) must never take index.lock: it fails a concurrent `git merge` in that worktree.
const NO_OPTIONAL_LOCKS = { GIT_OPTIONAL_LOCKS: '0' };

// Agents commit (and auto-gc pack refs) in sibling worktrees outside our locks; git's 100ms default fails a ref write on any overlap.
export const gitLockWait = { ms: 3000 };

const waitForRefLock = () => ['-c', `core.filesRefLockTimeout=${gitLockWait.ms}`];

const INDEX_LOCK_FAILURE = /index\.lock|Unable to write index/;

// A concurrent writer in the worktree (an agent's reindex or format-on-save hook) can rewrite a
// file after it was staged, leaving the index out of step with the tree. `rebase --autostash` then
// can't save the worktree ("Entry '…' not uptodate. Cannot merge. Cannot autostash"). This matches
// that save-time failure only; a real rebase conflict says "CONFLICT" and must not be retried.
const AUTOSTASH_SAVE_RACE = /Cannot (?:save the current worktree state|autostash)|not uptodate/i;
export function isAutostashSaveRace(message: string): boolean {
  return AUTOSTASH_SAVE_RACE.test(message);
}

// git has no wait option for index.lock; another git process (an agent, an IDE) may hold it briefly.
async function retryOnIndexLock<T>(op: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + gitLockWait.ms;
  for (;;) {
    try {
      return await op();
    } catch (err) {
      if (!INDEX_LOCK_FAILURE.test(errorMessage(err)) || Date.now() >= deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

const gitExecOptions = (env: Record<string, string> = {}) => ({
  maxBuffer: 10 * 1024 * 1024,
  env: { ...process.env, ...NO_OPTIONAL_LOCKS, ...env },
  timeout: GIT_TIMEOUT_MS,
  killSignal: 'SIGKILL' as const,
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  return gitEnv(cwd, {}, ...args);
}

async function gitWithExitCode(cwd: string, args: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = execFile('git', ['-C', cwd, ...args], gitExecOptions());
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', (err) => reject(new GitError(`git ${args.join(' ')} failed: ${err.message}`, '')));
    child.on('close', (code, signal) => {
      if (code === null) reject(new GitError(`git ${args.join(' ')} failed: killed by ${signal}`, ''));
      else resolve({ code, stdout, stderr });
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

export type ChildRepoHead = { kind: 'branch'; name: string } | { kind: 'detached' } | { kind: 'invalid' };

const splitNul = (output: string): string[] => output.split('\0').filter((record) => record.length > 0);

function gitRefWrite(cwd: string, ...args: string[]): Promise<string> {
  return git(cwd, ...waitForRefLock(), ...args);
}

async function gitEnv(cwd: string, env: Record<string, string>, ...args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], gitExecOptions(env));
    return stdout.trim();
  } catch (err: any) {
    // Conflict explanations merge on stdout, other failures on stderr.
    const output = [err.stderr?.trim(), err.stdout?.trim()].filter(Boolean).join('\n');
    throw new GitError(`git ${args.join(' ')} failed: ${output || err.message}`, err.stderr ?? '');
  }
}

/** Like {@link git}, but never `.trim()`s stdout — required for `-z` porcelain
 * output, whose first record can legitimately start with a space (a blank
 * index-status column), which `.trim()` would silently eat and misalign every
 * `slice()` offset downstream. */
async function gitUntrimmed(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], gitExecOptions());
    return stdout;
  } catch (err: any) {
    const output = [err.stderr?.trim(), err.stdout?.trim()].filter(Boolean).join('\n');
    throw new GitError(`git ${args.join(' ')} failed: ${output || err.message}`, err.stderr ?? '');
  }
}

function isGitFailure(result: unknown): result is { ok: false; detail?: unknown } {
  return typeof result === 'object' && result !== null && 'ok' in result && result.ok === false;
}

async function withGitOperation<T>(
  type: string,
  attributes: Attributes,
  work: () => Promise<T>,
): Promise<T> {
  const operation = startActiveChildOperation(type, attributes);
  if (!operation) return work();
  try {
    const result = await work();
    if (isGitFailure(result)) {
      const reason = typeof result.detail === 'string' ? result.detail : 'git operation failed';
      operation.update({ 'git.result': 'error' });
      operation.fail(reason);
    } else {
      operation.update({ 'git.result': 'ok' });
      operation.end();
    }
    return result;
  } catch (error) {
    const reason = errorMessage(error);
    operation.update({ 'git.result': 'error' });
    operation.fail(reason);
    throw error;
  }
}

// git refuses to commit without user.name/user.email configured.
const IDENTITY = ['-c', 'user.name=Harmonic', '-c', 'user.email=harmonic@localhost'];

const pathsUnder = (childPath: string | undefined): string[] => (childPath === undefined ? [] : [`--src-prefix=a/${childPath}/`, `--dst-prefix=b/${childPath}/`]);

function literalPaths(paths: string[]): string[] {
  return paths.map((path) => `:(literal)${path}`);
}

// `merge-tree --write-tree` needs git >= 2.38; on an older git the flag is
// unknown and every call errors, which would look like a merge conflict.
let warnedMergeTreeUnsupported = false;
function warnOnceIfMergeTreeUnsupported(err: unknown): void {
  if (warnedMergeTreeUnsupported) return;
  const msg = String((err as { message?: string })?.message ?? err);
  if (!/write-tree/.test(msg)) return;
  if (!/unknown option|unknown switch|usage:|not a git command/i.test(msg)) return;
  warnedMergeTreeUnsupported = true;
  process.emitWarning(
    'git is older than 2.38 (no `merge-tree --write-tree`): epic-merge tier-2 ' +
      'squash/rebase containment detection is disabled; upgrade git to restore it (#218).',
    { code: 'HARMONIC_GIT_TOO_OLD' },
  );
}

function isMergeTreeUnsupportedError(stderr: string): boolean {
  return /write-tree/.test(stderr) && /unknown option|unknown switch|usage:|not a git command/i.test(stderr);
}

let warnedReconcileMergeUnsupported = false;
function warnOnceIfReconcileMergeUnsupported(): void {
  if (warnedReconcileMergeUnsupported) return;
  warnedReconcileMergeUnsupported = true;
  process.emitWarning(
    'git is older than 2.38 (no `merge-tree --write-tree`): reconciling a moved base by rebuilding the merge instead (ADR-0040).',
    { code: 'HARMONIC_GIT_TOO_OLD' },
  );
}

/** Resolves symlinks (e.g. macOS /var -> /private/var) even when the leaf no longer exists. */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonicalPath(parent), basename(path));
  }
}

export interface ListedWorktree {
  path: string;
  branch: string | null;
  /** Its `worktree add` has not finished, or was killed. */
  initializing?: true;
  /** The reason given to `git worktree lock`, `''` when none was. */
  lockedByOperator?: string;
}

export interface RemoveWorktreeOptions {
  /** Remove clones inside the worktree even if their work exists nowhere else. */
  discardClones?: boolean;
}

async function registeredWorktree(dir: string, worktreePath: string): Promise<ListedWorktree | undefined> {
  const target = canonicalPath(worktreePath);
  // Skips the main checkout, so no caller can ever delete it.
  const [, ...linked] = await Git.listWorktrees(dir);
  return linked.find((w) => canonicalPath(w.path) === target);
}

/** Rejects with {@link WorktreeKeptError} when removing `worktreePath` would lose work or override an operator's lock. */
async function assertRemovable(dir: string, worktreePath: string): Promise<void> {
  const lock = (await registeredWorktree(dir, worktreePath))?.lockedByOperator;
  const kept = [...(lock === undefined ? [] : [{ path: '.', reason: lockedReason(lock) }]), ...(await findUnsavedClones(worktreePath, git))];
  if (kept.length > 0) throw new WorktreeKeptError(worktreePath, kept);
}

/** The directory goes first: git refuses to remove a worktree whose `.git` file is damaged, but not one that is missing. */
async function deregisterWorktree(dir: string, worktreePath: string): Promise<void> {
  await rm(worktreePath, { recursive: true, force: true });
  // Doubled: a single --force refuses a locked worktree, and git holds one locked until `add` finishes.
  await git(dir, 'worktree', 'remove', '--force', '--force', worktreePath);
}

export const remoteTrackingRef = (remote: string, branch: string): string => `refs/remotes/${remote}/${branch}`;

export const Git = {
  /** HEAD of the repository whose git dir is `<childDir>/.git`, resolved explicitly so a broken clone never reports the enclosing repo's branch. */
  async childRepoHead(childDir: string): Promise<ChildRepoHead> {
    const { code, stdout } = await gitWithExitCode(childDir, [`--git-dir=${join(childDir, '.git')}`, 'symbolic-ref', '--short', '-q', 'HEAD']);
    if (code === 0) return { kind: 'branch', name: stdout.trim() };
    return code === 1 ? { kind: 'detached' } : { kind: 'invalid' };
  },

  /** The subset of `paths` (relative to `dir`) that `dir`'s ignore rules ignore. Exit 1 means none; any other failure throws. */
  async ignoredPaths(dir: string, paths: readonly string[]): Promise<Set<string>> {
    if (paths.length === 0) return new Set();
    // The `./` stops git reading a leading `:` as pathspec magic.
    const { code, stdout, stderr } = await gitWithExitCode(dir, ['check-ignore', '-z', '--stdin'], paths.map((path) => `./${path}\0`).join(''));
    if (code === 1) return new Set();
    if (code !== 0) throw new GitError(`git check-ignore failed: ${stderr.trim() || `exit code ${code}`}`, stderr);
    return new Set(splitNul(stdout).map((path) => path.slice(2)));
  },

  /** The subset of `paths` (relative to `dir`) that `dir`'s index records as gitlinks (mode 160000). */
  async gitlinkPaths(dir: string, paths: readonly string[]): Promise<Set<string>> {
    if (paths.length === 0) return new Set();
    const { code, stdout, stderr } = await gitWithExitCode(dir, ['ls-files', '--stage', '-z', '--', ...literalPaths([...paths])]);
    if (code !== 0) throw new GitError(`git ls-files failed: ${stderr.trim() || `exit code ${code}`}`, stderr);
    const links = splitNul(stdout).filter((record) => record.startsWith('160000 ')).map((record) => record.slice(record.indexOf('\t') + 1));
    return new Set(links);
  },

  currentBranch: (dir: string) => git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'),

  /** Resolve a revision to its object id (e.g. a branch tip, `HEAD`). */
  revParse: (dir: string, rev: string) => git(dir, 'rev-parse', rev),

  /** HEAD's object id, or `null` when the repo has no commits yet; throws when `dir` is not in a repo. */
  async headOid(dir: string): Promise<string | null> {
    const { code, stdout, stderr } = await gitWithExitCode(dir, ['rev-parse', '--verify', '-q', 'HEAD']);
    if (code === 0) return stdout.trim();
    if (code === 1) return null;
    throw new GitError(`git rev-parse HEAD failed in ${dir}: ${stderr.trim() || `exit code ${code}`}`, stderr);
  },

  commitCount: async (dir: string, ...revs: [string, ...string[]]): Promise<number> => parseInt(await git(dir, 'rev-list', '--count', ...revs), 10),

  /** Rejects with the git error when `dir` is not a repository with a resolvable `HEAD`. */
  assertRepo: async (dir: string): Promise<void> => {
    await git(dir, 'rev-parse', 'HEAD');
  },

  /** Whether the working tree at `dir` has uncommitted changes (tracked,
   * staged, or untracked). Empty `git status --porcelain` output → clean. */
  async isDirty(dir: string): Promise<boolean> {
    return (await git(dir, 'status', '--porcelain')).length > 0;
  },

  /** How many working-tree entries `git status --porcelain` reports — the
   * count a "N uncommitted" label reads from. One line per changed path
   * (a rename is a single line), so line count is the entry count. */
  async changeCount(dir: string): Promise<number> {
    const output = await git(dir, 'status', '--porcelain');
    return output.length === 0 ? 0 : output.split('\n').filter((line) => line.length > 0).length;
  },

  /** Paths whose working-tree changes a forced cleanup would discard. */
  async dirtyFiles(dir: string): Promise<string[]> {
    const records = (await gitUntrimmed(dir, ['status', '--porcelain', '-z'])).split('\0');
    const files: string[] = [];
    for (let index = 0; index < records.length - 1; index += 1) {
      const record = records[index]!;
      const status = record.slice(0, 2);
      files.push(record.slice(3));
      if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') index += 1;
    }
    return files;
  },

  /**
   * The symbolic branch HEAD points at, or `null` on a detached HEAD. Unlike
   * {@link currentBranch} (`--abbrev-ref`, which returns the literal `HEAD` when
   * detached), this never mis-reports a detached HEAD as a branch named "HEAD".
   * `symbolic-ref -q` exits non-zero (→ GitError) when HEAD is detached.
   */
  async symbolicBranch(dir: string): Promise<string | null> {
    try {
      return await git(dir, 'symbolic-ref', '--short', '-q', 'HEAD');
    } catch {
      return null;
    }
  },

  /**
   * The repository's configured default branch, independent of which branch a
   * worktree currently has checked out. `refs/remotes/origin/HEAD` remains
   * readable while the checkout is detached or parked on a task branch.
   */
  async defaultBranch(dir: string): Promise<string | null> {
    try {
      const remoteHead = await git(dir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD');
      return remoteHead.startsWith('origin/') ? remoteHead.slice('origin/'.length) : remoteHead;
    } catch {
      return null;
    }
  },

  /** The `origin` remote URL, or null when no origin is configured. */
  async originUrl(dir: string): Promise<string | null> {
    try {
      return await git(dir, 'remote', 'get-url', 'origin');
    } catch {
      return null;
    }
  },

  /** Fetch `branch` from `remote` into `refs/remotes/<remote>/<branch>` and return its tip oid. */
  async fetchRemoteBranch(dir: string, remote: string, branch: string): Promise<string> {
    const tracking = remoteTrackingRef(remote, branch);
    await git(dir, 'fetch', '--no-tags', remote, `+refs/heads/${branch}:${tracking}`);
    return Git.revParse(dir, tracking);
  },

  /** Push `oid` to `refs/heads/<branch>` on `remote` as a plain fast-forward, never forced. */
  async pushToRemoteBranch(
    dir: string,
    remote: string,
    oid: string,
    branch: string,
  ): Promise<{ ok: true } | { ok: false; detail: string }> {
    try {
      await git(dir, 'push', remote, `${oid}:refs/heads/${branch}`);
      return { ok: true };
    } catch (err) {
      return { ok: false, detail: errorMessage(err) };
    }
  },

  async remoteBranchTip(dir: string, remote: string, branch: string): Promise<string | null> {
    const out = await git(dir, 'ls-remote', '--heads', remote, `refs/heads/${branch}`);
    return out.split(/\s/)[0] || null;
  },

  async deleteRemoteBranch(dir: string, remote: string, branch: string, expectedTip: string): Promise<void> {
    const ref = `refs/heads/${branch}`;
    await git(dir, 'push', `--force-with-lease=${ref}:${expectedTip}`, remote, `:${ref}`);
  },

  /** Forced: the Ticket branch is Harmonic's own and a checkpoint overwrites it. */
  async pushHeadToRemoteBranch(dir: string, remote: string, branch: string): Promise<string> {
    await git(dir, 'push', '--force', remote, `HEAD:refs/heads/${branch}`);
    return Git.revParse(dir, 'HEAD');
  },

  /** Overwrites only what this branch once pointed at, so a reviewer's push to a PR branch is never lost, even once fetched. */
  async pushTaskBranch(dir: string, remote: string, branch: string): Promise<void> {
    const ref = `refs/heads/${branch}`;
    const local = await Git.revParse(dir, ref);
    const url = await git(dir, 'remote', 'get-url', '--push', remote);
    const tip = await Git.remoteBranchTip(dir, url, branch).catch((err: unknown) => {
      throw new GitError(`could not read ${branch} on ${remote}: ${errorMessage(err).replaceAll(url, remote)}`, '');
    });
    if (tip === local) return;
    if (tip !== null && !(await Git.isAncestor(dir, local, tip)) && !(await git(dir, 'reflog', 'show', '--format=%H', ref)).split('\n').includes(tip)) {
      throw new GitError(`${branch} on ${remote} has commits this branch does not have; merge them, or delete the remote branch`, '');
    }
    await git(dir, 'push', `--force-with-lease=${ref}:${tip ?? ''}`, remote, `${ref}:${ref}`);
  },

  resetHardTo: (dir: string, oid: string) => withRepoLock(dir, () => git(dir, 'reset', '--hard', oid)),

  /** Add a disposable worktree with a DETACHED HEAD at `oid` — no branch is
   * created or moved, so a verifier sees a stable tree it cannot merge. */
  addDetachedWorktree: (dir: string, worktreePath: string, oid: string) =>
    withRepoLock(dir, () => git(dir, 'worktree', 'add', '--detach', worktreePath, oid)),

  /**
   * Whether local branch `name` exists. Never throws: `show-ref --verify
   * --quiet` exits non-zero when the ref is absent.
   */
  branchExists: (dir: string, name: string): Promise<boolean> => Git.refExists(dir, `refs/heads/${name}`),

  async refExists(dir: string, ref: string): Promise<boolean> {
    try {
      await git(dir, 'show-ref', '--verify', '--quiet', ref);
      return true;
    } catch {
      return false;
    }
  },

  setRef: (dir: string, ref: string, oid: string) => withRepoLock(dir, () => gitRefWrite(dir, 'update-ref', ref, oid)),

  deleteRef: (dir: string, ref: string) => withRepoLock(dir, () => gitRefWrite(dir, 'update-ref', '-d', ref)),

  /**
   * Create local branch `name` at `startPoint` WITHOUT checking it out. Fails
   * if the branch already exists; callers guard with {@link branchExists}.
   * Takes the base-repo lock.
   */
  createBranch: (dir: string, name: string, startPoint: string) =>
    withGitOperation('git.branch-cut', { 'git.branch': name, 'git.ref': startPoint }, () =>
      withRepoLock(dir, () => gitRefWrite(dir, 'branch', name, startPoint)),
    ),

  /** Delete local branch `name` (`-D`, force). Under the base-repo lock. */
  deleteBranch: (dir: string, name: string) =>
    withRepoLock(dir, () => gitRefWrite(dir, 'branch', '-D', name)),

  /**
   * Add a worktree on new branch `newBranch`, under the base-repo lock (scoped
   * to `dir`). `startPoint` is where `newBranch` forks from; omitted, git forks
   * from the base repo's current HEAD. A start-point that is not checked out is
   * fine: git never moves the base repo's own HEAD.
   */
  addWorktree: (dir: string, worktreePath: string, newBranch: string, startPoint?: string) =>
    withGitOperation('git.branch-cut', { 'git.branch': newBranch, 'git.ref': startPoint ?? 'HEAD' }, () =>
      withRepoLock(dir, () =>
        gitRefWrite(dir, 'worktree', 'add', '-b', newBranch, worktreePath, ...(startPoint ? [startPoint] : [])),
      ),
    ),

  /**
   * Add a worktree that checks out an EXISTING branch (no `-b`);
   * {@link addWorktree}'s create-only `-b` form would fail on an existing branch.
   */
  addWorktreeCheckout: (dir: string, worktreePath: string, branch: string) =>
    withRepoLock(dir, () => git(dir, 'worktree', 'add', worktreePath, branch)),

  assertRemovable,

  unsavedClones: (worktreePath: string) => findUnsavedClones(worktreePath, git),

  /** Rejects with {@link WorktreeKeptError} on unsaved work or an operator's lock, unless `discardClones`. */
  removeWorktree: (dir: string, worktreePath: string, { discardClones = false }: RemoveWorktreeOptions = {}): Promise<void> =>
    withRepoLock(dir, async () => {
      if (!discardClones) await assertRemovable(dir, worktreePath);
      if (await registeredWorktree(dir, worktreePath)) return deregisterWorktree(dir, worktreePath);
      await git(dir, 'worktree', 'remove', '--force', worktreePath);
    }),

  /** Put `worktreePath` back on `branch`'s tip with no local changes. `clean -fd` leaves repositories cloned inside it alone. */
  resetWorktree: (dir: string, worktreePath: string, branch: string) =>
    withRepoLock(dir, async () => {
      await git(worktreePath, 'reset', '--hard');
      await git(worktreePath, 'checkout', '--force', branch);
      await git(worktreePath, 'clean', '-fd');
    }),

  /** Deregister worktrees whose directory is gone, e.g. after a caller force-removed one from disk without going through `removeWorktree`. */
  pruneWorktrees: (dir: string) => withRepoLock(dir, () => git(dir, 'worktree', 'prune')),

  /**
   * Whether `worktreePath` is a live, registered git worktree of the base repo
   * at `dir`. True requires BOTH that git resolves a work tree rooted *at* the
   * path — not a parent repository it walked up into — AND that the path is in
   * the base repo's `worktree list`. A directory that exists on disk but was
   * deregistered (its `.git` gitlink or backing admin dir gone) is false.
   */
  async isValidWorktree(dir: string, worktreePath: string): Promise<boolean> {
    if (!existsSync(worktreePath)) return false;
    let top: string;
    try {
      top = await git(worktreePath, 'rev-parse', '--show-toplevel');
    } catch {
      return false;
    }
    const target = realpathSync(worktreePath);
    if (realpathSync(top) !== target) return false;
    const registered = await Git.listWorktrees(dir);
    return registered.some((w) => existsSync(w.path) && realpathSync(w.path) === target);
  },

  /**
   * Clears `worktreePath` for a fresh {@link addWorktree} unless it is already usable; `discarded` means a stale directory was deleted.
   * Rejects with {@link WorktreeKeptError} on unsaved work or an operator's lock.
   */
  clearUnusableWorktree: (dir: string, worktreePath: string): Promise<'usable' | 'free' | 'discarded'> =>
    withRepoLock(dir, async () => {
      const onDisk = existsSync(worktreePath);
      const registered = await registeredWorktree(dir, worktreePath);
      if (!registered?.initializing && (await Git.isValidWorktree(dir, worktreePath))) return 'usable';
      if (onDisk) await assertRemovable(dir, worktreePath);
      if (registered) await deregisterWorktree(dir, worktreePath);
      else await rm(worktreePath, { recursive: true, force: true });
      return onDisk ? 'discarded' : 'free';
    }),

  /** Deletes unsaved work and overrides locks: callers check {@link assertRemovable} first. */
  removeRegisteredWorktree: (dir: string, worktreePath: string): Promise<void> =>
    withRepoLock(dir, async () => {
      if (await registeredWorktree(dir, worktreePath)) await deregisterWorktree(dir, worktreePath);
    }),

  /** How many of `branch`'s commits no other local or remote-tracking branch has. */
  commitsOnlyOn: async (dir: string, branch: string): Promise<number> =>
    Number(await git(dir, 'rev-list', '--count', `refs/heads/${branch}`, '--not', `--exclude=${branch}`, '--branches', '--remotes')),

  /**
   * Deletes only a `harmonic/` branch, and after the worktree: git refuses while one has it checked out.
   * Rejects with {@link WorktreeKeptError} on unsaved work or an operator's lock, unless `discardClones`.
   */
  removeWorktreeAndDeleteBranch: (
    dir: string,
    worktreePath: string,
    branch: string | null,
    beforeRemove: () => Promise<boolean>,
    { discardClones = false }: RemoveWorktreeOptions = {},
  ): Promise<boolean> =>
    withRepoLock(dir, async () => {
      if (!(await beforeRemove())) return false;
      if (!discardClones) await assertRemovable(dir, worktreePath);
      if (await registeredWorktree(dir, worktreePath)) await deregisterWorktree(dir, worktreePath);
      else await git(dir, 'worktree', 'prune');
      if (branch?.startsWith('harmonic/') && (await Git.branchExists(dir, branch))) await gitRefWrite(dir, 'branch', '-D', branch);
      return true;
    }),

  /**
   * List Git's registered worktrees and their checked-out local branches.
   * Detached worktrees carry `branch: null`.
   */
  async listWorktrees(dir: string): Promise<ListedWorktree[]> {
    return withRepoLock(dir, async () => {
      const entries: ListedWorktree[] = [];
      let current: ListedWorktree | undefined;
      await forEachYielding((await git(dir, 'worktree', 'list', '--porcelain')).split('\n'), async (line) => {
        if (line.startsWith('worktree ')) {
          if (current) entries.push(current);
          current = { path: line.slice('worktree '.length), branch: null };
        } else if (line.startsWith('branch refs/heads/') && current) {
          current.branch = line.slice('branch refs/heads/'.length);
        } else if (line === 'locked initializing' && current) {
          current.initializing = true;
        } else if (/^locked( |$)/.test(line) && current) {
          current.lockedByOperator = line.slice('locked '.length);
        }
      });
      if (current) entries.push(current);
      return entries;
    });
  },

  /** Bytes on disk via `du`, keeping big trees off the JS heap; null when the size can't be read. */
  async worktreeSize(path: string): Promise<number | null> {
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync('du', ['-sk', '--', path], {
        maxBuffer: 1024 * 1024,
        timeout: DU_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      }));
    } catch (err) {
      // du exits non-zero on unreadable subdirs but still prints a usable total.
      stdout = err instanceof Error && 'stdout' in err && typeof err.stdout === 'string' ? err.stdout : '';
    }
    const kib = /^(\d+)/.exec(stdout.trim());
    return kib ? Number(kib[1]) * 1024 : null;
  },

  async pathExists(path: string): Promise<boolean> {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  },

  /** Snapshot everything in the worktree onto its branch; no-op when clean.
   * Returns the new HEAD oid, or `null` when nothing was committed. */
  async commitAll(worktreePath: string, message: string): Promise<string | null> {
    await git(worktreePath, 'add', '-A');
    const status = await git(worktreePath, 'status', '--porcelain');
    if (status.length === 0) return null;
    await gitRefWrite(worktreePath, ...IDENTITY, 'commit', '-m', message);
    return git(worktreePath, 'rev-parse', 'HEAD');
  },

  /** Stage only `paths` and commit them onto the checkout's current branch; no-op
   * when they introduce no staged change (so re-closing an already-closed ticket
   * commits nothing). Unlike {@link commitAll} this never sweeps up unrelated
   * working-tree changes. Returns the new HEAD oid, or `null` when nothing was
   * committed. */
  async commitPaths(dir: string, paths: string[], message: string): Promise<string | null> {
    if (paths.length === 0) return null;
    await git(dir, 'add', '--', ...paths);
    try {
      await git(dir, 'diff', '--cached', '--quiet', '--', ...paths);
      return null;
    } catch {
      // A non-zero exit means there are staged changes to commit.
    }
    await gitRefWrite(dir, ...IDENTITY, 'commit', '-m', message, '--', ...paths);
    return git(dir, 'rev-parse', 'HEAD');
  },

  stage: (dir: string, paths: string[]) =>
    withRepoLock(dir, async () => {
      await git(dir, 'add', '--', ...literalPaths(paths));
      logger.info('git: staged workspace paths', { 'git.dir': dir, 'git.path_count': paths.length });
    }),

  unstage: (dir: string, paths: string[]) =>
    withRepoLock(dir, async () => {
      await git(dir, 'restore', '--staged', '--', ...literalPaths(paths));
      logger.info('git: unstaged workspace paths', { 'git.dir': dir, 'git.path_count': paths.length });
    }),

  discard: (dir: string, paths: string[]) =>
    withRepoLock(dir, async () => {
      const selectedPaths = literalPaths(paths);
      const trackedPaths = (await git(dir, 'ls-files', '-z', '--', ...selectedPaths)).split('\0').filter(Boolean);
      if (trackedPaths.length > 0) {
        await git(dir, 'restore', '--worktree', '--', ...literalPaths(trackedPaths));
      }
      await git(dir, 'clean', '-fd', '--', ...selectedPaths);
      logger.info('git: discarded workspace paths', { 'git.dir': dir, 'git.path_count': paths.length });
    }),

  commit: (dir: string, message: string) =>
    withRepoLock(dir, async () => {
      await gitRefWrite(dir, ...IDENTITY, 'commit', '-m', message);
      logger.info('git: committed workspace changes', { 'git.dir': dir });
    }),

  async hasCommits(dir: string): Promise<boolean> {
    const { code, stderr } = await gitWithExitCode(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (code > 1) throw new GitError(`git rev-parse failed: ${stderr.trim() || `exit code ${code}`}`, stderr);
    return code === 0;
  },

  async workspaceDiff(dir: string, relPath: string): Promise<string> {
    if (await Git.hasCommits(dir)) {
      const changes = await git(dir, 'diff', 'HEAD', '--', ...literalPaths([relPath]));
      if (changes || (await git(dir, 'ls-files', '--', ...literalPaths([relPath])))) return changes;
    }
    const { code, stdout, stderr } = await gitWithExitCode(dir, ['diff', '--no-index', '--', '/dev/null', relPath]);
    if (code > 1) throw new GitError(`git diff failed: ${stderr.trim() || `exit code ${code}`}`, stderr);
    return stdout;
  },

  /** Per-file `additions<TAB>deletions<TAB>path` of what the run's branch adds
   * over the merge base. `--numstat` reports exact line counts, unlike `--stat`,
   * whose `+`/`-` graph is a width-capped histogram, not a count. */
  diffStat: (dir: string, baseBranch: string, branch: string) =>
    git(dir, 'diff', '--numstat', `${baseBranch}...${branch}`),

  numstatRange: (dir: string, base: string, oid: string) => git(dir, 'diff', '--numstat', `${base}..${oid}`),

  emptyTreeOid: (dir: string) => git(dir, 'hash-object', '-t', 'tree', '/dev/null'),

  /** The shared ancestor Git uses for a three-dot diff range. */
  mergeBase: (dir: string, base: string, head: string) => git(dir, 'merge-base', base, head),

  forkPoint: (dir: string, branch: string, bases: readonly string[]): Promise<string> => git(dir, 'merge-base', branch, ...bases),

  /** Full unified diff of what the run's branch adds over the merge base — the
   * same `baseBranch...branch` range {@link diffStat} counts, so a parsed
   * per-file hunk view and the diffstat agree. */
  diffUnified: (dir: string, baseBranch: string, branch: string, childPath?: string) =>
    git(dir, 'diff', ...pathsUnder(childPath), `${baseBranch}...${branch}`),

  /**
   * The full unified diff `oid` adds over `base`, computed straight from the
   * object store (`base..oid`, not the three-dot merge-base form `diffStat`
   * uses), so a `base` that has since moved doesn't change the result. Works
   * against any two revisions reachable in `dir`'s object store — no checkout
   * required.
   */
  diffRange: (dir: string, base: string, oid: string) => git(dir, 'diff', `${base}..${oid}`),

  /** The frozen whole-Epic diff from an integration merge commit:
   * `git diff <M>^1 <M>^2` — first parent (base-before) against second (epic-tip).
   * Reads the merge commit's own parents straight from the object store — no
   * branch or checkout required. */
  diffMergeCommit: (dir: string, mergeOid: string, childPath?: string) => git(dir, 'diff', ...pathsUnder(childPath), `${mergeOid}^1`, `${mergeOid}^2`),

  /**
   * Per-file `additions<TAB>deletions<TAB>path` of a live worktree's current
   * state — committed AND uncommitted tracked changes — against `baseOid` (the
   * fork point). For a running attempt whose work is not yet snapshotted or
   * committed, `base...branch` in the canonical checkout shows nothing; this
   * shows what the agent has actually done so far. `--numstat` gives exact line
   * counts (the `--stat` graph is a width-capped histogram, not a count).
   * Read-only — never touches the worktree's index or HEAD. Untracked (never-added)
   * files are not included, exactly as `git diff <commit>` omits them.
   */
  worktreeDiffStat: (worktreeDir: string, baseOid: string) =>
    git(worktreeDir, 'diff', '--numstat', baseOid),

  /** Full unified diff of a live worktree's current state (committed + uncommitted
   * tracked changes) against `baseOid`. The hunk-level companion to
   * {@link worktreeDiffStat}; same read-only, lock-free contract. */
  worktreeDiffUnified: (worktreeDir: string, baseOid: string) =>
    git(worktreeDir, 'diff', baseOid),

  /**
   * Whether `branch` is already merged into `baseBranch` — i.e. `git
   * merge-base --is-ancestor <branch> <baseBranch>` exits 0. Never throws: any
   * non-zero exit (including "not an ancestor") resolves `false`.
   */
  async isAncestor(dir: string, baseBranch: string, branch: string): Promise<boolean> {
    try {
      await git(dir, 'merge-base', '--is-ancestor', branch, baseBranch);
      return true;
    } catch {
      return false;
    }
  },

  async taskMergeCommit(dir: string, baseBranch: string, branch: string): Promise<string | null> {
    const branchOid = await Git.revParse(dir, branch);
    const commits = await git(dir, 'rev-list', '--first-parent', '--merges', '--parents', `${branch}..${baseBranch}`);
    let found: string | null = null;
    await forEachYielding(commits.split('\n'), (line) => {
      const [mergeOid, , secondParent] = line.split(' ');
      if (found === null && secondParent === branchOid) found = mergeOid ?? null;
    });
    return found;
  },

  /**
   * Count of commits on `tip` that are not on `base` (`git rev-list --count
   * <base>..<tip>`). Never throws: an unknown ref or any other git failure
   * resolves 0.
   */
  async commitsAhead(dir: string, base: string, tip: string): Promise<number> {
    try {
      const out = await git(dir, 'rev-list', '--count', `${base}..${tip}`);
      const count = parseInt(out, 10);
      return Number.isFinite(count) ? count : 0;
    } catch {
      return 0;
    }
  },

  /**
   * Whether merging `branch` into `baseBranch` would introduce **no net
   * content** — `branch`'s work is already present in `baseBranch` even when its
   * commits were **squashed or rebased** so the tip is *not* a literal ancestor.
   * A real 3-way merge via `merge-tree --write-tree` yields the merged tree,
   * and the work is contained iff that tree equals `baseBranch`'s own tree. A
   * merge **conflict** makes `merge-tree` exit non-zero — treated as
   * not-contained (`false`). Requires git ≥ 2.38 (`--write-tree`); no checkout
   * or worktree needed. Never throws.
   */
  async isContentContained(dir: string, baseBranch: string, branch: string): Promise<boolean> {
    try {
      const baseTree = (await git(dir, 'rev-parse', `${baseBranch}^{tree}`)).trim();
      // On a clean merge `merge-tree --write-tree` prints the merged tree OID
      // on the first line and exits 0; on conflict it exits non-zero.
      const out = await git(dir, 'merge-tree', '--write-tree', baseBranch, branch);
      const mergedTree = out.split('\n', 1)[0]?.trim() ?? '';
      return mergedTree !== '' && mergedTree === baseTree;
    } catch (err) {
      warnOnceIfMergeTreeUnsupported(err);
      return false;
    }
  },

  /**
   * The absolute path of the worktree that currently has `branch` checked out,
   * or `null` when no worktree does. A detached worktree has no `branch
   * refs/heads/<name>` line in `worktree list --porcelain`, so it never matches.
   */
  async branchCheckedOutAt(dir: string, branch: string): Promise<string | null> {
    const out = await git(dir, 'worktree', 'list', '--porcelain');
    let path: string | null = null;
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
      else if (line === `branch refs/heads/${branch}` && path) return path;
    }
    return null;
  },

  /**
   * Compare-and-swap the branch ref `refs/heads/<branch>` from `expectedOld` to
   * `newOid` (git's own `update-ref <ref> <new> <old>` atomic CAS). Returns
   * `{ ok:false }` (never throws) when the ref no longer points at
   * `expectedOld`. Only ever touches the ref, never a checkout.
   */
  async casUpdateRef(dir: string, branch: string, newOid: string, expectedOld: string): Promise<{ ok: boolean; detail?: string }> {
    try {
      await gitRefWrite(dir, 'update-ref', `refs/heads/${branch}`, newOid, expectedOld);
      return { ok: true };
    } catch (err) {
      return { ok: false, detail: err instanceof GitError ? err.message : String(err) };
    }
  },

  /**
   * Reconcile a merge `builtOid` (built off a snapshot `builtOid^1`) onto a
   * base that has since moved to `tipOid`, without re-running the agentic
   * build: `git merge-tree --write-tree` treats `builtOid^1` as the merge
   * base of `tipOid` and `builtOid`, so the resulting tree is `tipOid` plus
   * exactly what the build changed (including any conflict resolutions
   * already baked into `builtOid`'s tree). The new commit's parents are
   * `tipOid` (the live base) and `builtOid^2` (the task tip) — never
   * `builtOid` itself, which would make the discarded build an ancestor.
   * `{ ok: false, unsupported: true }` on git < 2.38 (no `--write-tree`);
   * `{ ok: false, paths }` on a real reconcile conflict OR a base that
   * rewound past the build's snapshot (paths empty in the rewind case).
   * Never throws.
   */
  async reconcileMerge(
    dir: string,
    tipOid: string,
    builtOid: string,
  ): Promise<{ ok: true; mergeOid: string } | { ok: false; paths: string[] } | { ok: false; unsupported: true }> {
    return withGitOperation('git.reconcile', { 'git.ref': tipOid }, async () => {
      const snapshotOid = await git(dir, 'rev-parse', `${builtOid}^1`);
      if (!(await Git.isAncestor(dir, tipOid, snapshotOid))) return { ok: false, paths: [] };
      try {
        const { stdout } = await execFileAsync(
          'git',
          ['-C', dir, 'merge-tree', '--write-tree', '--name-only', '--no-messages', tipOid, builtOid],
          { maxBuffer: 10 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL' },
        );
        const treeOid = stdout.split('\n', 1)[0]?.trim();
        if (!treeOid) return { ok: false, paths: [] };
        const taskTip = await git(dir, 'rev-parse', `${builtOid}^2`);
        const message = await git(dir, 'log', '-1', '--format=%B', builtOid);
        const mergeOid = await git(dir, ...IDENTITY, 'commit-tree', treeOid, '-p', tipOid, '-p', taskTip, '-m', message);
        return { ok: true, mergeOid };
      } catch (err: any) {
        const stderr = String(err?.stderr ?? '');
        if (isMergeTreeUnsupportedError(stderr)) {
          warnOnceIfReconcileMergeUnsupported();
          return { ok: false, unsupported: true };
        }
        const stdout = String(err?.stdout ?? '');
        const paths = stdout.split('\n').slice(1).map((line) => line.trim()).filter(Boolean);
        return { ok: false, paths };
      }
    });
  },

  /**
   * Merge `branch` into the worktree at `worktreeDir`'s currently checked-out
   * (or detached) HEAD, returning `{ ok:false }` with git's output on conflict
   * after aborting. Takes no base-repo lock. A fast-forward-able branch
   * fast-forwards, otherwise a merge commit is created — either way HEAD ends
   * at a descendant of the base.
   */
  async mergeNoEdit(worktreeDir: string, branch: string, noFastForward = false): Promise<{ ok: boolean; detail?: string }> {
    return withGitOperation(
      'git.merge',
      { 'git.branch': branch, 'git.ref': 'HEAD' },
      async () => {
        try {
          await gitRefWrite(worktreeDir, ...IDENTITY, 'merge', ...(noFastForward ? ['--no-ff'] : []), '--no-edit', branch);
          return { ok: true };
        } catch (err) {
          const detail = err instanceof GitError ? err.message : String(err);
          try {
            await git(worktreeDir, 'merge', '--abort');
          } catch (abortErr) {
            logger.debug('git: merge --abort failed after a non-conflict merge failure', {
              'git.dir': worktreeDir,
              'git.branch': branch,
              error: errorMessage(abortErr),
            });
          }
          return { ok: false, detail };
        }
      },
    );
  },

  /**
   * Merge `branch` into the worktree at `worktreeDir`'s checked-out HEAD,
   * LEAVING a conflicted merge in progress (conflict markers + `MERGE_HEAD`)
   * instead of aborting, unlike {@link mergeNoEdit}. A clean merge commits
   * immediately (`--no-edit`) and returns `{ ok: true }`.
   */
  async mergeLeavingConflict(worktreeDir: string, branch: string): Promise<{ ok: boolean; detail?: string }> {
    return withGitOperation(
      'git.merge',
      { 'git.branch': branch, 'git.ref': 'HEAD' },
      async () => {
        try {
          await gitRefWrite(worktreeDir, ...IDENTITY, 'merge', '--no-edit', branch);
          return { ok: true };
        } catch (err) {
          return { ok: false, detail: err instanceof GitError ? err.message : String(err) };
        }
      },
    );
  },

  /**
   * Rebase the branch checked out at `worktreeDir` onto `ontoOid` (linear replay).
   * A conflict (`conflict: true`) is left IN PROGRESS (markers, `REBASE_HEAD`)
   * and returned rather than thrown; any other failure (a missing worktree) is
   * `conflict: false`, nothing in progress. A rebase an earlier
   * conflict left in progress is aborted first, never resumed. A dirty
   * working copy is autostashed and reapplied after a successful rebase; if
   * the reapply itself conflicts, git exits 0 but leaves unmerged paths, so
   * that is detected and also returned as `conflict: true`. If unmerged paths
   * from an earlier, never-resolved autostash conflict are already present
   * after the pre-rebase abort, that is also `conflict: true`, and no rebase
   * is attempted (`--autostash` cannot run with unmerged entries in the tree).
   * On success the worktree HEAD is the rebased tip (a descendant of `ontoOid`).
   */
  async rebaseOnto(
    worktreeDir: string,
    ontoOid: string,
  ): Promise<{ ok: true; rebasedTip: string } | { ok: false; conflict: boolean; detail: string }> {
    const hasUnmergedPaths = async () => {
      const unmerged = await git(worktreeDir, 'diff', '--name-only', '--diff-filter=U');
      return unmerged.trim().length > 0;
    };
    return withGitOperation(
      'git.rebase',
      { 'git.branch': 'HEAD', 'git.ref': ontoOid },
      async () => {
        await git(worktreeDir, 'rebase', '--abort').catch((abortErr) => {
          logger.debug('git: pre-rebase abort of a stray in-progress rebase failed', {
            'git.dir': worktreeDir,
            'git.ref': ontoOid,
            error: errorMessage(abortErr),
          });
        });
        if (await hasUnmergedPaths().catch(() => false)) {
          return { ok: false, conflict: true, detail: 'unresolved conflicts from an earlier rebase remain' };
        }
        try {
          try {
            await gitRefWrite(worktreeDir, ...IDENTITY, 'rebase', '--autostash', ontoOid);
          } catch (err) {
            if (!isAutostashSaveRace(errorMessage(err))) throw err;
            await git(worktreeDir, 'rebase', '--abort').catch(() => {});
            await git(worktreeDir, 'add', '-A');
            await gitRefWrite(worktreeDir, ...IDENTITY, 'rebase', '--autostash', ontoOid);
          }
          if (await hasUnmergedPaths()) {
            return { ok: false, conflict: true, detail: 'autostash re-apply conflicted after rebase' };
          }
          const rebasedTip = await Git.revParse(worktreeDir, 'HEAD');
          return { ok: true, rebasedTip };
        } catch (err) {
          const conflict = await git(worktreeDir, 'rev-parse', '--verify', '--quiet', 'REBASE_HEAD').then(() => true, () => false);
          return { ok: false, conflict, detail: err instanceof GitError ? err.message : String(err) };
        }
      },
    );
  },

  async conflictedFiles(worktreeDir: string): Promise<string[]> {
    const out = await git(worktreeDir, 'diff', '--name-only', '--diff-filter=U');
    return out.split('\n').filter((line) => line.length > 0);
  },

  /** Abort a rebase left in progress, restoring the pre-rebase tip; a no-op when none is in progress. */
  async abortRebase(worktreeDir: string): Promise<void> {
    await git(worktreeDir, 'rebase', '--abort').catch((err) => {
      logger.debug('git: rebase --abort found nothing to abort', { 'git.dir': worktreeDir, error: errorMessage(err) });
    });
  },

  /**
   * Fast-forward the checkout at `dir` to `oid` (`merge --ff-only`), under the
   * base-repo lock, advancing the branch ref and the working tree together.
   * `--ff-only` is itself a compare-and-swap: it refuses (→ `{ ok:false }`,
   * never throws) unless the current tip is an ancestor of `oid`. No merge
   * state is left behind on refusal, so no abort is needed.
   */
  async ffOnly(dir: string, oid: string): Promise<{ ok: boolean; detail?: string }> {
    return withGitOperation('git.ff-only', { 'git.ref': oid }, () =>
      withRepoLock(dir, async () => {
        try {
          await gitRefWrite(dir, 'merge', '--ff-only', oid);
          return { ok: true };
        } catch (err) {
          return { ok: false, detail: err instanceof GitError ? err.message : String(err) };
        }
      }),
    );
  },

  /**
   * Merge `branch` into `worktreeDir`'s checked-out HEAD, ALWAYS creating a
   * merge commit (`--no-ff`). On a textual conflict the conflicted merge is
   * LEFT IN PROGRESS (markers + `MERGE_HEAD`), mirroring
   * {@link mergeLeavingConflict}'s contract; any other failure (e.g. a dirty
   * tree, nothing to merge) aborts cleanly instead.
   */
  async mergeNoFf(
    worktreeDir: string,
    branch: string,
  ): Promise<{ ok: true; mergeOid: string } | { ok: false; conflict: boolean; detail: string }> {
    return withGitOperation(
      'git.merge',
      { 'git.branch': branch, 'git.ref': 'HEAD' },
      async () => {
        try {
          await retryOnIndexLock(() => gitRefWrite(worktreeDir, ...IDENTITY, 'merge', '--no-ff', '--no-edit', branch));
          return { ok: true, mergeOid: await Git.revParse(worktreeDir, 'HEAD') };
        } catch (err) {
          const detail = err instanceof GitError ? err.message : String(err);
          const conflict = await git(worktreeDir, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD').then(
            () => true,
            () => false,
          );
          if (!conflict) {
            try {
              await git(worktreeDir, 'merge', '--abort');
            } catch (abortErr) {
              logger.debug('git: merge --abort failed after a non-conflict merge failure', {
                'git.dir': worktreeDir,
                'git.branch': branch,
                error: errorMessage(abortErr),
              });
            }
          }
          return { ok: false, conflict, detail };
        }
      },
    );
  },

  /**
   * Distinct paths git considers unmerged in `worktreeDir`. `ls-files -u`
   * prints one line per stage per conflicted path; deduped down to the paths
   * themselves. Empty once nothing is conflicted.
   */
  async unmergedPaths(worktreeDir: string): Promise<string[]> {
    const out = await git(worktreeDir, 'ls-files', '-u');
    if (out.length === 0) return [];
    const paths = new Set<string>();
    for (const line of out.split('\n')) {
      const path = line.split('\t')[1];
      if (path) paths.add(path);
    }
    return [...paths];
  },

  /**
   * Finalise an in-progress merge once conflicts are resolved and staged
   * (`git commit --no-edit` under the Harmonic identity). Fails (never throws)
   * when unmerged paths remain.
   */
  async completeMerge(worktreeDir: string): Promise<{ ok: true; mergeOid: string } | { ok: false; detail: string }> {
    return withGitOperation('git.merge-complete', { 'git.ref': 'HEAD' }, async () => {
      try {
        await gitRefWrite(worktreeDir, ...IDENTITY, 'commit', '--no-edit');
        return { ok: true, mergeOid: await Git.revParse(worktreeDir, 'HEAD') };
      } catch (err) {
        return { ok: false, detail: err instanceof GitError ? err.message : String(err) };
      }
    });
  },

  /** Abort an in-progress merge, best-effort — there may be none in progress. */
  async abortMerge(worktreeDir: string): Promise<void> {
    return withGitOperation('git.merge-abort', { 'git.ref': 'HEAD' }, async () => {
      logger.debug('git: aborting in-progress merge', { 'git.dir': worktreeDir });
      try {
        await git(worktreeDir, 'merge', '--abort');
      } catch (err) {
        logger.debug('git: merge --abort found nothing to abort (or failed)', {
          'git.dir': worktreeDir,
          error: errorMessage(err),
        });
      }
    });
  },

  /**
   * Revert merge commit `mergeOid` relative to its first parent (`-m 1`). Lets
   * a `GitError` propagate; there is no fallback if the revert itself fails.
   */
  async revertMergeCommit(worktreeDir: string, mergeOid: string): Promise<string> {
    return withGitOperation('git.revert', { 'git.ref': mergeOid }, async () => {
      await gitRefWrite(worktreeDir, ...IDENTITY, 'revert', '-m', '1', '--no-edit', mergeOid);
      return Git.revParse(worktreeDir, 'HEAD');
    });
  },

  /** Every dirty path (staged, unstaged, untracked, each file individually)
   * `git status --porcelain=v1 -z --untracked-files=all` reports at `dir`. A
   * rename/copy record contributes both its old and new path. */
  async dirtyPathsSnapshot(dir: string): Promise<Set<string>> {
    const out = await gitUntrimmed(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const records = out.split('\0');
    const paths = new Set<string>();
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      if (!record) continue;
      paths.add(record.slice(3));
      if (record[0] === 'R' || record[0] === 'C') {
        const orig = records[++i];
        if (orig) paths.add(orig);
      }
    }
    return paths;
  },

  unstagedPaths: async (dir: string): Promise<Set<string>> => new Set((await gitUntrimmed(dir, ['diff', '--name-only', '--no-renames', '-z'])).split('\0').filter(Boolean)),

  async indexMatches(dir: string, rev: string): Promise<boolean> {
    const args = ['diff', '--cached', '--quiet', rev];
    const { code, stderr } = await gitWithExitCode(dir, args);
    if (code > 1) throw new GitError(`git ${args.join(' ')} failed: ${stderr.trim()}`, stderr);
    return code === 0;
  },

  /** Per-path `A`/`M`/`D` status between two commit-ish revisions, straight
   * from the object store (`--no-renames`, so a rename never hides as one
   * combined record). Works without a checkout of either revision. */
  async changedPaths(dir: string, oldRev: string, newRev: string): Promise<Array<{ status: 'A' | 'M' | 'D'; path: string }>> {
    const out = await git(dir, 'diff', '--name-status', '--no-renames', '-z', oldRev, newRev);
    const records = out.split('\0').filter((record) => record.length > 0);
    const result: Array<{ status: 'A' | 'M' | 'D'; path: string }> = [];
    for (let i = 0; i < records.length; i += 2) {
      const status = records[i]!.charAt(0) as 'A' | 'M' | 'D';
      const path = records[i + 1];
      if (path) result.push({ status, path });
    }
    return result;
  },

  /** The tree entry for `path` at `rev` — its mode (`100644`/`100755` regular,
   * `120000` symlink, `160000` gitlink) and blob/tree oid — or `null` when
   * `path` does not exist at `rev`. */
  async lsTreeEntry(dir: string, rev: string, path: string): Promise<{ mode: string; oid: string } | null> {
    const out = await git(dir, 'ls-tree', '-z', rev, '--', `:(literal)${path}`);
    const record = out.split('\0').find((r) => r.length > 0);
    if (!record) return null;
    const meta = record.slice(0, record.indexOf('\t')).split(' ');
    const mode = meta[0];
    const oid = meta[2];
    return mode && oid ? { mode, oid } : null;
  },

  /** Raw bytes of blob `oid` (`git cat-file -p`), unlike the string-returning
   * helpers above — safe for binary content. */
  async blobBytes(dir: string, oid: string): Promise<Buffer> {
    const { stdout } = await execFileAsync('git', ['-C', dir, 'cat-file', '-p', oid], {
      maxBuffer: 10 * 1024 * 1024,
      timeout: GIT_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      encoding: 'buffer',
    });
    return stdout as unknown as Buffer;
  },

  /** Update the index AND working tree for `paths` to their content at `rev`
   * (`git checkout <rev> -- <paths>`), batched to keep argv bounded. Never
   * touches paths outside the given list. */
  async checkoutPathsFromRev(dir: string, rev: string, paths: string[]): Promise<void> {
    const CHUNK = 200;
    for (let i = 0; i < paths.length; i += CHUNK) {
      await git(dir, 'checkout', rev, '--', ...literalPaths(paths.slice(i, i + CHUNK)));
    }
  },

  /** Remove `paths` from the index AND working tree (`git rm -q -f`), batched
   * to keep argv bounded. `-f` because HEAD may already lack the path while the
   * index still holds the old blob, which plain `git rm` refuses as staged. */
  async removePaths(dir: string, paths: string[]): Promise<void> {
    const CHUNK = 200;
    for (let i = 0; i < paths.length; i += CHUNK) {
      await git(dir, 'rm', '-q', '-f', '--ignore-unmatch', '--', ...literalPaths(paths.slice(i, i + CHUNK)));
    }
  },

  /** Point the index entry for `path` at blob `oid` with mode `mode`
   * (`git update-index --add --cacheinfo`) WITHOUT touching the working tree. */
  setIndexBlob: (dir: string, path: string, mode: string, oid: string) =>
    git(dir, 'update-index', '--add', '--cacheinfo', `${mode},${oid},${path}`),

  /** Remove `path` from the index only (`git update-index --force-remove`),
   * leaving whatever is on disk at `path` untouched. */
  removeIndexEntry: (dir: string, path: string) => git(dir, 'update-index', '--force-remove', '--', path),

  /** A three-way textual merge of `oursPath` against `basePath` and
   * `theirsPath` (`git merge-file -p`), printed rather than written in place.
   * `ok: false` on any conflict; nothing is ever written by this call. */
  async mergeFileResult(oursPath: string, basePath: string, theirsPath: string): Promise<{ ok: true; content: Buffer } | { ok: false }> {
    try {
      const { stdout } = await execFileAsync('git', ['merge-file', '-p', oursPath, basePath, theirsPath], {
        maxBuffer: 10 * 1024 * 1024,
        timeout: GIT_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        encoding: 'buffer',
      });
      return { ok: true, content: stdout as unknown as Buffer };
    } catch (err: any) {
      if (typeof err.code === 'number') return { ok: false };
      throw new GitError(`git merge-file failed: ${err.message}`, '');
    }
  },
};
