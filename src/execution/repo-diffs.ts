import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { HOME_REPO_PATH, type AttemptRepoDiff, type AttemptRow, type TaskRepo, type TaskRow } from '../db/schema.js';
import { parseUnifiedDiff, type DiffFile } from '../domain/unified-diff.js';
import { orFallback } from '../error-handling.js';
import { forEachYielding } from '../reliability/yield.js';
import { baseRefs } from './changed-repos.js';
import { Git } from './git.js';
import { attemptDiffFiles, attemptDiffStat } from './worktree-diff.js';

type DiffTask = Pick<TaskRow, 'id' | 'workingDir' | 'isolationMode' | 'repos'>;
type DiffAttempt = Pick<AttemptRow, 'id' | 'state' | 'branch' | 'repoDiffs'>;

export interface RepoDiffFile extends DiffFile {
  repo: string;
}

export function spannedRepos(task: Pick<TaskRow, 'repos'>): TaskRepo[] | null {
  return task.repos && task.repos.length > 1 ? task.repos : null;
}

export async function branchCandidate({ workingDir, repos }: Pick<TaskRow, 'workingDir' | 'repos'>, branch: string, homeBase: string): Promise<string | null> {
  for (const { path, baseBranch } of spannedRepos({ repos }) ?? [{ path: HOME_REPO_PATH, baseBranch: homeBase }]) {
    const dir = join(workingDir, path);
    const base = path === HOME_REPO_PATH ? homeBase : baseBranch;
    if (base !== null && (await Git.commitsAhead(dir, base, branch)) > 0) return Git.revParse(dir, branch);
  }
  return null;
}

function repoDir(task: DiffTask, path: string): string {
  const dir = join(task.workingDir, path);
  // Without its own .git, git would silently answer for the enclosing Home Repo.
  if (!existsSync(join(dir, '.git'))) throw new Error(`${dir} is no longer a git repository`);
  return dir;
}

const baseRevision = (dir: string, baseOid: string | null): Promise<string> => (baseOid === null ? Git.emptyTreeOid(dir) : Promise.resolve(baseOid));

/** An earlier Attempt may already have merged the branch, so its fork is read from the base as it was before that merge. */
async function branchFork(dir: string, baseBranch: string, headOid: string, ranInPod: boolean): Promise<string> {
  const bases: string[] = [];
  for (const base of await baseRefs(dir, baseBranch, ranInPod)) {
    const mergeOid = await Git.taskMergeCommit(dir, base, headOid);
    bases.push(mergeOid === null ? base : `${mergeOid}^1`);
  }
  return Git.forkPoint(dir, headOid, bases);
}

async function snapshotRepo(task: DiffTask, branch: string | null, repo: TaskRepo, earlier: AttemptRepoDiff | undefined, ranInPod: boolean): Promise<AttemptRepoDiff> {
  const dir = repoDir(task, repo.path);
  const direct = task.isolationMode !== 'worktree';
  const headOid = direct ? await Git.headOid(dir) : await Git.revParse(dir, branch!);
  const unchangedSinceEarlier = earlier !== undefined && earlier.stat !== null && earlier.headOid === headOid;
  // Once merged, the branch no longer shows what it added, so recomputing would lose the diff.
  if (unchangedSinceEarlier) return earlier;
  const baseOid = direct ? repo.baseOid : await branchFork(dir, repo.baseBranch!, headOid!, ranInPod);
  const stat = headOid === null || headOid === baseOid ? '' : await Git.numstatRange(dir, await baseRevision(dir, baseOid), headOid);
  return { path: repo.path, baseBranch: repo.baseBranch, baseOid, headOid, stat };
}

async function mapRepos<R extends { path: string }, T>(task: DiffTask, attempt: DiffAttempt, repos: readonly R[], op: string, read: (repo: R) => Promise<T>, fallback: (repo: R) => T): Promise<T[]> {
  const results: T[] = [];
  await forEachYielding(repos, async (repo) => {
    const context = { taskId: task.id, attemptId: attempt.id, repo: repo.path };
    results.push(await orFallback(() => read(repo), { op, level: 'warn', context }, fallback(repo)));
  });
  return results;
}

export async function snapshotRepoDiffs(task: DiffTask, attempt: DiffAttempt, ranInPod = false): Promise<AttemptRepoDiff[] | null> {
  const repos = spannedRepos(task);
  if (!repos) return null;
  const earlier = new Map(attempt.repoDiffs?.map((repo) => [repo.path, repo]));
  return mapRepos(task, attempt, repos, 'repoDiffs.snapshot', (repo) => snapshotRepo(task, attempt.branch, repo, earlier.get(repo.path), ranInPod), (repo) => earlier.get(repo.path) ?? { ...repo, headOid: null, stat: null });
}

type DiffSource = { kind: 'frozen'; repos: AttemptRepoDiff[] } | { kind: 'live'; repos: TaskRepo[] } | { kind: 'none' };

function diffSource(task: DiffTask, attempt: DiffAttempt): DiffSource {
  const running = attempt.state === 'running';
  const liveCheckoutsMayHaveMoved = running && task.isolationMode !== 'worktree';
  if (attempt.repoDiffs && !liveCheckoutsMayHaveMoved) return { kind: 'frozen', repos: attempt.repoDiffs };
  const repos = running ? spannedRepos(task) : null;
  return repos ? { kind: 'live', repos } : { kind: 'none' };
}

export async function attemptRepoStats(task: DiffTask, attempt: DiffAttempt): Promise<Pick<AttemptRepoDiff, 'path' | 'baseBranch' | 'stat'>[] | null> {
  const source = diffSource(task, attempt);
  if (source.kind === 'none') return null;
  if (source.kind === 'frozen') return source.repos.map(({ path, baseBranch, stat }) => ({ path, baseBranch, stat }));
  return mapRepos(task, attempt, source.repos, 'repoDiffs.stat', async ({ path, baseBranch, baseOid }) => {
    const dir = repoDir(task, path);
    const stat = task.isolationMode === 'worktree'
      ? await attemptDiffStat(dir, { branch: attempt.branch, baseBranch, stat: null })
      : await Git.worktreeDiffStat(dir, await baseRevision(dir, baseOid));
    return { path, baseBranch, stat };
  }, ({ path, baseBranch }) => ({ path, baseBranch, stat: null }));
}

export async function frozenRepoDiff(task: DiffTask, { path, baseOid, headOid, stat }: AttemptRepoDiff): Promise<string> {
  if (!stat || headOid === null) return '';
  const dir = repoDir(task, path);
  return Git.diffRange(dir, await baseRevision(dir, baseOid), headOid);
}

export async function attemptRepoDiffFiles(task: DiffTask, attempt: DiffAttempt): Promise<RepoDiffFile[] | null> {
  const tagged = (path: string, files: DiffFile[]): RepoDiffFile[] => files.map((file) => ({ ...file, repo: path }));
  const source = diffSource(task, attempt);
  if (source.kind === 'none') return null;
  if (source.kind === 'frozen') {
    return (await mapRepos(task, attempt, source.repos, 'repoDiffs.files', async (repo) => tagged(repo.path, parseUnifiedDiff(await frozenRepoDiff(task, repo))), () => [])).flat();
  }
  return (await mapRepos(task, attempt, source.repos, 'repoDiffs.files', async ({ path, baseBranch, baseOid }) => {
    const dir = repoDir(task, path);
    const files = task.isolationMode === 'worktree'
      ? await attemptDiffFiles(dir, { branch: attempt.branch, baseBranch, diffBaseOid: null, diffHeadOid: null })
      : parseUnifiedDiff(await Git.worktreeDiffUnified(dir, await baseRevision(dir, baseOid)));
    return tagged(path, files);
  }, () => [])).flat();
}
