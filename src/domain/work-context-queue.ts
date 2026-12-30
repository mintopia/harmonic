import { join, sep } from 'node:path';
import { HOME_REPO_PATH, type TaskRepo, type TaskRow, type TaskState, type WorkspaceRow } from '../db/schema.js';
import { bestEffort, orFallback } from '../error-handling.js';
import { forEachYielding } from '../reliability/yield.js';
import { ensureChildEpicBranch, parseIntegrationBranch } from '../execution/epic-repos.js';
import { Git } from '../execution/git.js';
import type { TrackerRef } from '../tracker/ref.js';
import type { EpicBranchStep } from './epic-merge-events.js';
import { detectChildRepos } from '../repository/child-repos.js';
import { DomainError } from './errors.js';
import { withWorkContextLock } from './task-lock.js';
import { repoKey } from './work-context-key.js';

/** A paused Task holds too: its unfinished work is still in the live checkout. */
const HOLDING_STATES: TaskState[] = ['working', 'paused'];

const DETECTION_TTL_MS = 10_000;

export function workContextHeldReason(holder: Pick<TaskRow, 'id' | 'state'>): string {
  return `Work Context held by task ${holder.id} (${holder.state})`;
}

export class WorkContextHeldError extends DomainError {
  constructor(
    taskId: number,
    public readonly holder: TaskRow,
  ) {
    super('conflict', `task ${taskId} cannot start yet: ${workContextHeldReason(holder)}`);
    this.name = 'WorkContextHeldError';
  }
}

export interface WorkContextSnapshot {
  /** The Task `task` must wait for, or undefined when it is free to start. */
  holderOf(task: TaskRow): Promise<TaskRow | undefined>;
  /** Count a Task that started after the snapshot was taken. */
  add(task: TaskRow): Promise<void>;
}

export interface WorkContextQueueDeps {
  listTasks: (states: TaskState[]) => Promise<TaskRow[]>;
  getWorkspaces: () => Promise<WorkspaceRow[]>;
  recordEpicBranchStep: (workspaceId: number, epicRef: TrackerRef, step: EpicBranchStep) => Promise<void>;
}

type RepoOwner = Pick<TaskRow, 'workspaceId' | 'workingDir'>;

/** See ADR-0060. */
export class WorkContextQueue {
  private readonly detections = new Map<string, { at: number; paths: Promise<string[]> }>();

  constructor(private readonly deps: WorkContextQueueDeps) {}

  async snapshot(): Promise<WorkContextSnapshot> {
    const holders = new Map<string, TaskRow>();
    const add = async (task: TaskRow): Promise<void> => {
      if (task.isolationMode !== 'direct') return;
      for (const repo of await this.repoSet(task)) {
        if (!holders.has(repo)) holders.set(repo, task);
      }
    };
    await forEachYielding(await this.deps.listTasks(HOLDING_STATES), add);
    return {
      add,
      holderOf: async (task) => {
        if (task.isolationMode !== 'direct') return undefined;
        const dir = repoKey(task.workingDir);
        const holder = holders.get(dir);
        if (holder) return holder;
        if (![...holders.keys()].some((repo) => repo.startsWith(dir + sep))) return undefined;
        for (const repo of await this.repoSet(task)) {
          const childHolder = holders.get(repo);
          if (childHolder) return childHolder;
        }
        return undefined;
      },
    };
  }

  async assertFree(task: TaskRow): Promise<void> {
    if (task.isolationMode !== 'direct') return;
    const holder = await (await this.snapshot()).holderOf(task);
    if (holder) throw new WorkContextHeldError(task.id, holder);
  }

  /** `start` must move `task` to `working` before it resolves: that is what holds the repos once the lock is released. */
  async admit<T>(task: TaskRow, start: (repos?: TaskRepo[]) => Promise<T | undefined>): Promise<T | undefined> {
    this.detections.clear();
    const paths = task.repos ? null : await this.repoPaths(task);
    if (task.isolationMode !== 'direct') return start(paths ? await this.recordWorktreeBases(task, paths) : undefined);
    return withWorkContextLock('direct', async () => {
      const holding = await this.deps.listTasks(HOLDING_STATES);
      if (!holding.some((holder) => holder.id === task.id)) await this.assertFree(task);
      return start(paths ? await this.recordBases(task.workingDir, paths) : undefined);
    });
  }

  private async repoSet(task: TaskRow): Promise<ReadonlySet<string>> {
    const dir = repoKey(task.workingDir);
    const paths = task.repos?.map((repo) => repo.path) ?? (await this.repoPaths(task));
    return new Set(paths.map((path) => join(dir, path)));
  }

  private async recordBases(workingDir: string, paths: readonly string[]): Promise<TaskRepo[]> {
    const repos: TaskRepo[] = [];
    await forEachYielding(paths, async (path) => {
      const dir = join(workingDir, path);
      const baseOid = await orFallback(() => Git.headOid(dir), { op: 'workContextQueue.recordBases', level: 'warn', context: { dir } }, null);
      repos.push({ path, baseBranch: await Git.symbolicBranch(dir), baseOid });
    });
    return repos;
  }

  /** A Child Repo with no commits is left out: there is nothing to cut a Task branch from. */
  private async recordWorktreeBases(task: TaskRow, paths: readonly string[]): Promise<TaskRepo[]> {
    const withCommits: string[] = [];
    await forEachYielding(paths, async (path) => {
      const dir = join(task.workingDir, path);
      const unborn = path !== HOME_REPO_PATH && (await orFallback(async () => (await Git.headOid(dir)) === null, { op: 'workContextQueue.recordWorktreeBases', level: 'warn', context: { dir } }, false));
      if (!unborn) withCommits.push(path);
    });
    const repos = await this.recordBases(task.workingDir, withCommits);
    const epicRef = parseIntegrationBranch(task.baseBranch);
    if (epicRef === null) return repos.map((repo) => (repo.path === HOME_REPO_PATH && task.baseBranch ? { ...repo, baseBranch: task.baseBranch } : repo));
    return this.basedOnEpic(task, epicRef, task.baseBranch!, repos);
  }

  /** The Epic may have been cut before a Child Repo was switched on, so this cuts any branch still missing. */
  private async basedOnEpic(task: TaskRow, epicRef: TrackerRef, branch: string, repos: readonly TaskRepo[]): Promise<TaskRepo[]> {
    const based: TaskRepo[] = [];
    await forEachYielding(repos, async (repo) => {
      const { path } = repo;
      const context = { taskId: task.id, repo: path, branch };
      if (path !== HOME_REPO_PATH && task.workspaceId !== null) {
        const workspaceId = task.workspaceId;
        await bestEffort(() => ensureChildEpicBranch(task.workingDir, path, branch, (step) => this.deps.recordEpicBranchStep(workspaceId, epicRef, step)), { op: 'workContextQueue.cutEpicBranch', level: 'warn', context });
      }
      if (path !== HOME_REPO_PATH && repo.baseBranch === null) based.push(repo);
      else based.push({ path, baseBranch: branch, baseOid: await orFallback(() => Git.revParse(join(task.workingDir, path), branch), { op: 'workContextQueue.epicBase', level: 'warn', context }, repo.baseOid) });
    });
    return based;
  }

  async childRepoPaths(owner: RepoOwner): Promise<string[]> {
    return (await this.repoPaths(owner)).filter((path) => path !== HOME_REPO_PATH);
  }

  private async repoPaths(task: RepoOwner): Promise<string[]> {
    const dir = repoKey(task.workingDir);
    const workspace = (await this.deps.getWorkspaces()).find(({ id }) => id === task.workspaceId);
    const switchedOff = new Set((workspace?.disabledChildRepos ?? []).map((path) => join(repoKey(workspace!.workingDir), path)));
    return [HOME_REPO_PATH, ...(await this.usableChildRepos(dir)).filter((path) => !switchedOff.has(join(dir, path)))];
  }

  private usableChildRepos(dir: string): Promise<string[]> {
    const cached = this.detections.get(dir);
    if (cached && Date.now() - cached.at < DETECTION_TTL_MS) return cached.paths;
    const paths = orFallback(
      async () => (await detectChildRepos(dir)).filter((repo) => repo.problems.length === 0).map((repo) => repo.path),
      { op: 'workContextQueue.detectChildRepos', level: 'warn', context: { dir } },
      [],
    );
    this.detections.set(dir, { at: Date.now(), paths });
    return paths;
  }
}
