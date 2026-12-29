import { join, sep } from 'node:path';
import type { TaskRow, TaskState, WorkspaceRow } from '../db/schema.js';
import { orFallback } from '../error-handling.js';
import { forEachYielding } from '../reliability/yield.js';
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
}

/**
 * Makes direct-mode Tasks take turns when their repo sets share a repo (ADR-0060).
 * A repo set is the Working Directory plus its usable, switched-on Child Repos.
 */
export class WorkContextQueue {
  private readonly startedWith = new Map<number, ReadonlySet<string>>();
  private readonly detections = new Map<string, { at: number; paths: Promise<string[]> }>();

  constructor(private readonly deps: WorkContextQueueDeps) {}

  async snapshot(): Promise<WorkContextSnapshot> {
    const holders = new Map<string, TaskRow>();
    const add = async (task: TaskRow): Promise<void> => {
      if (task.isolationMode !== 'direct') return;
      for (const repo of this.startedWith.get(task.id) ?? (await this.repoSet(task))) {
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

  /**
   * Run `start`, which moves `task` to `working`, only if no other Task holds one of its repos.
   * Check and start are one atomic step. `start` returns undefined when it did not start the Task.
   */
  async admit<T>(task: TaskRow, start: () => Promise<T | undefined>): Promise<T | undefined> {
    if (task.isolationMode !== 'direct') return start();
    this.detections.delete(repoKey(task.workingDir));
    const repos = await this.repoSet(task);
    return withWorkContextLock('direct', async () => {
      const holding = await this.deps.listTasks(HOLDING_STATES);
      const holdingIds = new Set(holding.map((holder) => holder.id));
      for (const id of this.startedWith.keys()) if (!holdingIds.has(id)) this.startedWith.delete(id);
      if (!holdingIds.has(task.id)) await this.assertFree(task);
      const started = await start();
      if (started !== undefined) this.startedWith.set(task.id, repos);
      return started;
    });
  }

  private async repoSet(task: TaskRow): Promise<ReadonlySet<string>> {
    const dir = repoKey(task.workingDir);
    const workspace = (await this.deps.getWorkspaces()).find(({ id }) => id === task.workspaceId);
    const switchedOff = new Set((workspace?.disabledChildRepos ?? []).map((path) => join(repoKey(workspace!.workingDir), path)));
    const children = (await this.usableChildRepos(dir)).filter((repo) => !switchedOff.has(repo));
    return new Set([dir, ...children]);
  }

  private usableChildRepos(dir: string): Promise<string[]> {
    const cached = this.detections.get(dir);
    if (cached && Date.now() - cached.at < DETECTION_TTL_MS) return cached.paths;
    const paths = orFallback(
      async () => (await detectChildRepos(dir)).filter((repo) => repo.problems.length === 0).map((repo) => join(dir, repo.path)),
      { op: 'workContextQueue.detectChildRepos', level: 'warn', context: { dir } },
      [],
    );
    this.detections.set(dir, { at: Date.now(), paths });
    return paths;
  }
}
