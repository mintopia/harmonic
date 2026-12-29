import { existsSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { GitError } from './errors.js';
import { forEachYielding } from '../reliability/yield.js';
import { startOperation } from '../telemetry/operations.js';
import { WorktreeKeptError } from '../execution/unsaved-clones.js';
import { belongsToHomeRepoTask, presentChildWorktrees, recordedChildWorktrees, type ChildWorktree, type WorktreeAdded } from '../execution/task-worktree.js';
import type { TaskRepo } from '../db/schema.js';

/** A non-terminal Task the runner may still be, or become, active on. */
export interface ActiveTask {
  id: number;
  workspaceId: number;
  repos: TaskRepo[] | null;
}

type ActiveTaskSource = () => Promise<readonly ActiveTask[]>;

export interface ManagedWorkspace {
  id: number;
  workingDir: string;
}

type WorkspaceSource = () => Promise<readonly ManagedWorkspace[]>;

export interface WorktreeRecord {
  path: string;
  branch: string | null;
}

export interface WorktreeRepository {
  listWorktrees(repoDir: string): Promise<readonly WorktreeRecord[]>;
  isDirty(dir: string): Promise<boolean>;
  isValidWorktree(repoDir: string, worktreePath: string): Promise<boolean>;
  addWorktreeCheckout(repoDir: string, worktreePath: string, branch: string): Promise<unknown>;
  branchExists(repoDir: string, branch: string): Promise<boolean>;
  childRepoPaths(homeDir: string): Promise<readonly string[]>;
  ensureChildWorktree(child: ChildWorktree, branch: string, base: null): Promise<WorktreeAdded>;
  removeWorktreeAndDeleteBranch(
    repoDir: string,
    worktreePath: string,
    branch: string | null,
    beforeRemove: () => Promise<boolean>,
  ): Promise<boolean>;
}

export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

const TASK_WORKTREE_NAME = /^task-(\d+)$/;

function parseTaskId(name: string): number | null {
  const match = TASK_WORKTREE_NAME.exec(name);
  return match ? Number(match[1]) : null;
}

/**
 * Boot/periodic worktree reconciliation. A live Task's worktree is recreated
 * when missing; a terminal Task's clean worktree is removed; anything dirty,
 * unreadable, unrecognized, or holding unsaved clones is left on disk for the
 * inventory to surface to an operator. Only paths under the managed worktree root are ever touched.
 */
export class WorktreeReconciler {
  private readonly managedRoot: string;
  private lastReconciledAt: number | null = null;

  /** When reconciliation last completed in this process (scheduled or on-demand), or null before its first run. */
  get reconciledAt(): number | null {
    return this.lastReconciledAt;
  }

  constructor(
    private readonly activeTasks: ActiveTaskSource,
    private readonly workspaces: WorkspaceSource,
    private readonly git: WorktreeRepository,
    worktreesDir: string,
    /** Reap the removed worktree's jCodeMunch index; defaults to a no-op. */
    private readonly reapIndex: (absPath: string) => Promise<void> = async () => {},
  ) {
    this.managedRoot = resolve(worktreesDir);
  }

  private worktreePathForTask(taskId: number): string {
    return join(this.managedRoot, `task-${taskId}`);
  }

  private branchForTask(taskId: number): string {
    return `harmonic/task-${taskId}`;
  }

  async reconcile(workspaceId?: number): Promise<{ removed: number; recreated: number; flagged: number }> {
    const operation = startOperation({ type: 'worktree.reconcile', attributes: workspaceId === undefined ? {} : { 'workspace.id': workspaceId } });
    try {
      const result = await operation.run(() => this.reconcileAll(workspaceId));
      operation.update({
        'worktree.removed': result.removed,
        'worktree.recreated': result.recreated,
        'worktree.flagged': result.flagged,
      });
      operation.end();
      this.lastReconciledAt = Date.now();
      return result;
    } catch (error) {
      operation.fail(error);
      throw error;
    }
  }

  private async reconcileAll(workspaceId?: number): Promise<{ removed: number; recreated: number; flagged: number }> {
    const activeByWorkspace = new Map<number, ActiveTask[]>();
    await forEachYielding(await this.activeTasks(), async (task) => {
      const list = activeByWorkspace.get(task.workspaceId) ?? [];
      list.push(task);
      activeByWorkspace.set(task.workspaceId, list);
    });

    let removed = 0;
    let recreated = 0;
    let flagged = 0;
    let firstError: unknown;

    const workspaces = (await this.workspaces()).filter((workspace) => workspaceId === undefined || workspace.id === workspaceId);
    await forEachYielding(workspaces, async (workspace) => {
      try {
        const active = activeByWorkspace.get(workspace.id) ?? [];

        let worktrees: readonly WorktreeRecord[];
        try {
          worktrees = await this.git.listWorktrees(workspace.workingDir);
        } catch (error) {
          if (error instanceof GitError && /not a git repository/i.test(`${error.message}\n${error.stderr}`)) return;
          throw error;
        }

        const missing = await this.recreateMissing(workspace, active);
        recreated += missing.recreated;
        flagged += missing.flagged;
        const activeIds = new Set(active.map((task) => task.id));
        const outcome = await this.removeOrFlag(workspace, worktrees, activeIds);
        removed += outcome.removed;
        flagged += outcome.flagged;
      } catch (error) {
        firstError ??= error;
      }
    });

    if (firstError !== undefined) throw firstError;
    return { removed, recreated, flagged };
  }

  private async recreateMissing(
    workspace: ManagedWorkspace,
    active: readonly ActiveTask[],
  ): Promise<{ recreated: number; flagged: number }> {
    let recreated = 0;
    let flagged = 0;
    await forEachYielding(active, async (task) => {
      const path = this.worktreePathForTask(task.id);
      const branch = this.branchForTask(task.id);
      if (await this.git.isValidWorktree(workspace.workingDir, path)) {
        const children = await this.recreateMissingChildren(workspace, task, path, branch);
        recreated += children.recreated;
        flagged += children.flagged;
        return;
      }
      if (existsSync(path)) {
        flagged++;
        return;
      }
      if (!(await this.git.branchExists(workspace.workingDir, branch))) return;
      await this.git.addWorktreeCheckout(workspace.workingDir, path, branch);
      flagged += (await this.recreateMissingChildren(workspace, task, path, branch)).flagged;
      recreated++;
    });
    return { recreated, flagged };
  }

  /** Counts the Task's worktree once, however many Child Repos were missing from it. */
  private async recreateMissingChildren(workspace: ManagedWorkspace, task: ActiveTask, path: string, branch: string): Promise<{ recreated: number; flagged: number }> {
    let recreated = false;
    let flagged = false;
    await forEachYielding(recordedChildWorktrees({ workingDir: workspace.workingDir, repos: task.repos }, path), async (child) => {
      if (existsSync(child.worktreeDir)) {
        flagged ||= !(await this.git.isValidWorktree(child.repoDir, child.worktreeDir));
        return;
      }
      if (!existsSync(child.repoDir)) return;
      recreated = (await this.git.ensureChildWorktree(child, branch, null)) === 'from-existing-branch' || recreated;
    });
    return { recreated: Number(recreated), flagged: Number(flagged) };
  }

  private async isClean(path: string, children: readonly ChildWorktree[]): Promise<boolean> {
    if (await this.git.isDirty(path)) return false;
    for (const { repoDir, worktreeDir } of children) {
      if (!(await this.git.isValidWorktree(repoDir, worktreeDir)) || (await this.git.isDirty(worktreeDir))) return false;
    }
    return true;
  }

  private async removeOrFlag(
    workspace: ManagedWorkspace,
    worktrees: readonly WorktreeRecord[],
    activeIds: ReadonlySet<number>,
  ): Promise<{ removed: number; flagged: number }> {
    let removed = 0;
    let flagged = 0;
    let childPaths: Promise<readonly string[]> | undefined;
    await forEachYielding(worktrees, async (worktree) => {
      const path = resolve(worktree.path);
      if (!isInside(this.managedRoot, path) || belongsToHomeRepoTask(this.managedRoot, path, worktrees)) return;
      const taskId = parseTaskId(basename(path));
      if (taskId === null) {
        flagged++;
        return;
      }
      if (activeIds.has(taskId)) return;

      if (!(await this.git.isValidWorktree(workspace.workingDir, path))) {
        flagged++;
        return;
      }
      const children = presentChildWorktrees(workspace.workingDir, path, await (childPaths ??= this.git.childRepoPaths(workspace.workingDir)));
      if (!(await this.isClean(path, children))) {
        flagged++;
        return;
      }
      const didRemove = await this.git.removeWorktreeAndDeleteBranch(workspace.workingDir, path, worktree.branch, async () => {
        const stillActive = (await this.activeTasks()).some((task) => task.id === taskId);
        return !stillActive && (await this.isClean(path, children));
      }).catch((error: unknown) => {
        if (!(error instanceof WorktreeKeptError)) throw error;
        flagged++;
        return false;
      });
      if (didRemove) {
        removed++;
        await this.reapIndex(path);
      }
    });
    return { removed, flagged };
  }
}
