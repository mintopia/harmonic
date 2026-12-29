import { resolve } from 'node:path';
import { dropIndexForPath } from '../execution/code-index.js';
import { isInside, WorktreeReconciler } from '../domain/worktree-reconciler.js';
import { worktreeId, WorktreeInventory } from '../domain/worktree-inventory.js';
import { forEachYielding } from '../reliability/yield.js';
import { singleFlight } from '../reliability/single-flight.js';
import { Git, type RemoveWorktreeOptions } from '../execution/git.js';
import { presentChildWorktrees, TaskWorktreeGit } from '../execution/task-worktree.js';
import { WorktreeKeptError, type UnsavedClone } from '../execution/unsaved-clones.js';
import { DomainError } from '../domain/errors.js';
import type { TaskRow } from '../db/schema.js';
import type { WorkspaceService } from '../domain/workspaces.js';
import type { TaskService } from '../domain/tasks.js';
import type { EventBus } from './bus.js';

export interface UnsavedWork {
  files: string[];
  clones: readonly UnsavedClone[];
}

export interface WorktreeServices {
  worktreeInventory: WorktreeInventory;
  publishWorktrees: () => Promise<void>;
  forceCleanupWorktree: (id: string, workspaceId?: number, options?: RemoveWorktreeOptions) => Promise<boolean | null>;
  dirtyWorktreeFiles: (id: string, workspaceId?: number) => Promise<UnsavedWork | null>;
  reconcileWorktrees: (workspaceId?: number) => Promise<Awaited<ReturnType<WorktreeReconciler['reconcile']>>>;
  worktreesReconciledAt: () => number | null;
}

async function dirtyFilesOfEveryRepo(worktreePath: string, homeDir: string | undefined): Promise<string[]> {
  const files = await Git.dirtyFiles(worktreePath);
  if (homeDir === undefined) return files;
  await forEachYielding(presentChildWorktrees(homeDir, worktreePath, await TaskWorktreeGit.childRepoPaths(homeDir)), async ({ path, worktreeDir }) => {
    files.push(...(await Git.dirtyFiles(worktreeDir)).map((file) => `${path}/${file}`));
  });
  return files;
}

export function createWorktreeServices(deps: {
  workspaces: WorkspaceService;
  tasks: TaskService;
  bus: EventBus;
  worktreesDir: string;
  managedWorktreesRoot: string;
}): WorktreeServices {
  const { workspaces, tasks, bus, worktreesDir, managedWorktreesRoot } = deps;
  const worktreeInventory = new WorktreeInventory(
    () => workspaces.list(),
    () => tasks.list(),
    TaskWorktreeGit,
    worktreesDir,
  );
  const worktreeReconciler = new WorktreeReconciler(
    async () => {
      const openTasks = await tasks.list({ state: 'open' });
      return openTasks
        .filter((task): task is TaskRow & { workspaceId: number } => task.workspaceId != null)
        .map((task) => ({ id: task.id, workspaceId: task.workspaceId, repos: task.repos }));
    },
    () => workspaces.list(),
    TaskWorktreeGit,
    worktreesDir,
    dropIndexForPath,
  );
  const publishWorktrees = singleFlight(async (): Promise<void> => {
    bus.emit('worktrees', await worktreeInventory.snapshot());
  });
  const forceCleanupWorktree = async (id: string, workspaceId?: number, options?: RemoveWorktreeOptions): Promise<boolean | null> => {
    const entry = (await worktreeInventory.snapshot()).find(
      (candidate) => worktreeId(candidate) === id,
    );
    if (!entry || (workspaceId !== undefined && entry.workspaceId !== workspaceId)) return null;

    const worktreePath = resolve(entry.path);
    if (!isInside(managedWorktreesRoot, worktreePath)) {
      throw new DomainError('forbidden', 'worktree is outside Harmonic’s managed worktree root');
    }
    const workspace = await workspaces.get(entry.workspaceId);
    if (!workspace) return false;

    const removed = await TaskWorktreeGit.removeWorktreeAndDeleteBranch(
      workspace.workingDir,
      worktreePath,
      entry.branch,
      async () => isInside(managedWorktreesRoot, resolve(worktreePath)),
      { ...options, unmergedBranches: 'delete' },
    ).catch(async (error: unknown) => {
      if (!(error instanceof WorktreeKeptError)) throw error;
      await publishWorktrees();
      throw new DomainError('conflict', `${error.message}. Force cleanup discards it.`);
    });
    if (removed) {
      await dropIndexForPath(worktreePath);
      await publishWorktrees();
    }
    return removed;
  };
  const dirtyWorktreeFiles = async (id: string, workspaceId?: number): Promise<UnsavedWork | null> => {
    const entry = (await worktreeInventory.snapshot()).find(
      (candidate) => worktreeId(candidate) === id,
    );
    if (!entry || (workspaceId !== undefined && entry.workspaceId !== workspaceId)) return null;

    const worktreePath = resolve(entry.path);
    if (!isInside(managedWorktreesRoot, worktreePath)) {
      throw new DomainError('forbidden', 'worktree is outside Harmonic’s managed worktree root');
    }
    const files = entry.dirty ? await dirtyFilesOfEveryRepo(worktreePath, (await workspaces.get(entry.workspaceId))?.workingDir) : [];
    return { files, clones: entry.unsavedClones };
  };
  type ReconciliationResult = Awaited<ReturnType<WorktreeReconciler['reconcile']>>;
  const reconciliationFlights = new Map<number | null, Promise<ReconciliationResult>>();
  let reconciliation = Promise.resolve();
  const reconcileWorktrees = (workspaceId?: number): Promise<ReconciliationResult> => {
    const key = workspaceId ?? null;
    const existing = reconciliationFlights.get(key);
    if (existing) return existing;
    const next = reconciliation.then(async () => {
      const result = await worktreeReconciler.reconcile(workspaceId);
      await publishWorktrees();
      return result;
    });
    reconciliation = next.then(() => undefined, () => undefined);
    reconciliationFlights.set(key, next);
    const clear = () => {
      if (reconciliationFlights.get(key) === next) reconciliationFlights.delete(key);
    };
    next.then(clear, clear);
    return next;
  };
  return {
    worktreeInventory,
    publishWorktrees,
    forceCleanupWorktree,
    dirtyWorktreeFiles,
    reconcileWorktrees,
    worktreesReconciledAt: () => worktreeReconciler.reconciledAt,
  };
}
