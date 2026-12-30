import type { ChildProcess } from 'node:child_process';
import type { SpawnProcessGroup } from './process-groups.js';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Git } from './git.js';
import { describeClones, WorktreeKeptError } from './unsaved-clones.js';
import { GitError } from '../domain/errors.js';
import { attempted, bestEffort, errorMessage, orFallback } from '../error-handling.js';
import { adapterFor } from './harness/registry.js';
import { dropIndexForPath } from './code-index.js';
import { parseIntegrationBranch } from './epic-coordinator.js';
import { EpicBaseNotReady, type MergeCoordinator } from './merge-coordinator.js';
import type { AutoDrive } from './auto-drive.js';
import type { HarnessConfig } from '../config.js';
import { HOME_REPO_PATH, type TaskRow, type AttemptRow } from '../db/schema.js';
import type { SessionStore } from '../domain/sessions.js';
import type { AttemptStore } from '../domain/attempts.js';
import type { SessionRetirementHook } from '../domain/session-retirement-coordinator.js';
import { logger } from '../logger.js';
import { recordedChildWorktrees, ensureChildWorktrees, removeTaskWorktree } from './task-worktree.js';
import type { ChildRepoStart, RunnerEvents, TaskEventAppender, Workspace } from './runner-options.js';

export interface WorkspaceProvisionerDeps {
  attempts: AttemptStore;
  sessionStore: SessionStore;
  mergeCoordinator: MergeCoordinator;
  autoDrive: AutoDrive | undefined;
  sessionRetirement: SessionRetirementHook | undefined;
  events: RunnerEvents;
  worktreesDir: string;
  spawnProcessGroup: SpawnProcessGroup;
  /** Absent → a Close with no Attempt drops its cleanup row. */
  taskEvents?: TaskEventAppender | undefined;
}

function notRemovedEvent(worktree: string, err: unknown): Record<string, unknown> {
  return err instanceof WorktreeKeptError
    ? { event: 'worktree-kept', worktree, reason: describeClones(err.clones) }
    : { event: 'worktree-remove-failed', worktree, error: errorMessage(err) };
}

export class WorkspaceProvisioner {
  constructor(private readonly deps: WorkspaceProvisionerDeps) {}

  private async record(run: Pick<AttemptRow, 'id'>, payload: Record<string, unknown>): Promise<void> {
    try {
      const event = await this.deps.attempts.appendEvent(run.id, { type: 'lifecycle', payload });
      this.deps.events.onAttemptEvent?.(event);
    } catch (err) {
      logger.error(`attempt ${run.id}: ${String(payload.event)} event append failed: ${String(err)}`);
    }
  }

  private async recordTask(task: Pick<TaskRow, 'id'>, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.deps.taskEvents?.appendEvent(task.id, payload);
      this.deps.events.onTaskEvent?.(task.id);
    } catch (err) {
      logger.error(`task ${task.id}: ${String(payload.event)} event append failed: ${String(err)}`);
    }
  }

  /**
   * Close: the ticket is cancelled; remove its branch and worktree and close
   * the tracker issue. Every step is a best-effort output side-effect.
   */
  async cleanupClosed(task: TaskRow, run: AttemptRow | undefined): Promise<void> {
    if (run) await this.cleanupClosedAttempt(task, run);
    else await this.cleanupClosedTask(task);
    if (this.deps.autoDrive && !(await this.deps.autoDrive.closeTicket(task, `Closed by a Harmonic operator without merging (task ${task.id}).`))) {
      logger.error(`task ${task.id} close: tracker issue could not be closed`);
    }
  }

  private async cleanupClosedAttempt(task: TaskRow, run: AttemptRow): Promise<void> {
    try {
      await this.deps.sessionRetirement?.onAttemptSettled(run, 'operator-cancel');
    } catch (err) {
      logger.error(`task ${task.id} close: session retirement failed: ${String(err)}`);
    }
    // git refuses to delete a branch a worktree still checks out.
    const session = run.sessionRowId === null ? null : await this.deps.sessionStore.get(run.sessionRowId).catch(() => null);
    if (session?.worktreePath && session.worktreeRepoDir && existsSync(session.worktreePath)) {
      const removedPath = session.worktreePath;
      const worktree = basename(removedPath);
      try {
        await removeTaskWorktree(session.worktreeRepoDir, removedPath);
        await dropIndexForPath(removedPath);
        await this.record(run, { event: 'worktree-removed', worktree });
      } catch (err) {
        logger[err instanceof WorktreeKeptError ? 'warn' : 'error'](`task ${task.id} close: worktree not removed: ${String(err)}`);
        await this.record(run, notRemovedEvent(worktree, err));
      }
    }
    if (
      run.branch &&
      (await Git.branchExists(task.workingDir, run.branch)) &&
      (await Git.branchCheckedOutAt(task.workingDir, run.branch).catch(() => null)) === null
    ) {
      try {
        await Git.deleteBranch(task.workingDir, run.branch);
        await this.record(run, { event: 'branch-deleted', branch: run.branch });
      } catch (err) {
        logger.error(`task ${task.id} close: branch '${run.branch}' removal failed: ${String(err)}`);
        await this.record(run, { event: 'branch-delete-failed', branch: run.branch, error: errorMessage(err) });
      }
    }
    await this.deleteChildBranches(task, (payload) => this.record(run, payload));
    this.deps.events.onAttemptFinished?.(await this.deps.attempts.get(run.id));
  }

  private async cleanupClosedTask(task: TaskRow): Promise<void> {
    const worktreePath = this.worktreePathForTask(task);
    if (existsSync(worktreePath)) {
      const worktree = basename(worktreePath);
      try {
        await removeTaskWorktree(task.workingDir, worktreePath);
        await dropIndexForPath(worktreePath);
        await this.recordTask(task, { event: 'worktree-removed', worktree });
      } catch (err) {
        logger[err instanceof WorktreeKeptError ? 'warn' : 'error'](`task ${task.id} close: worktree not removed: ${String(err)}`);
        await this.recordTask(task, notRemovedEvent(worktree, err));
      }
    }
    const branch = this.branchForTask(task);
    if (
      (await Git.branchExists(task.workingDir, branch).catch(() => false)) &&
      (await Git.branchCheckedOutAt(task.workingDir, branch).catch(() => null)) === null
    ) {
      try {
        await Git.deleteBranch(task.workingDir, branch);
        await this.recordTask(task, { event: 'branch-deleted', branch });
      } catch (err) {
        logger.error(`task ${task.id} close: branch '${branch}' removal failed: ${String(err)}`);
        await this.recordTask(task, { event: 'branch-delete-failed', branch, error: errorMessage(err) });
      }
    }
    await this.deleteChildBranches(task, (payload) => this.recordTask(task, payload));
  }

  private async deleteChildBranches(task: TaskRow, record: (payload: Record<string, unknown>) => Promise<void>): Promise<void> {
    const branch = this.branchForTask(task);
    for (const { path, repoDir, worktreeDir } of recordedChildWorktrees(task, this.worktreePathForTask(task))) {
      try {
        if (!existsSync(worktreeDir)) await Git.removeRegisteredWorktree(repoDir, worktreeDir);
        if (!(await Git.branchExists(repoDir, branch)) || (await Git.branchCheckedOutAt(repoDir, branch)) !== null) continue;
        await Git.deleteBranch(repoDir, branch);
        await record({ event: 'branch-deleted', branch, repo: path });
      } catch (err) {
        logger.error(`task ${task.id} close: branch '${branch}' removal failed in ${path}: ${String(err)}`);
        await record({ event: 'branch-delete-failed', branch, repo: path, error: errorMessage(err) });
      }
    }
  }

  worktreePathForTask(task: TaskRow): string {
    return join(this.deps.worktreesDir, `task-${task.id}`);
  }

  dispatchCwd(task: TaskRow): string {
    return task.isolationMode === 'worktree' ? this.worktreePathForTask(task) : task.workingDir;
  }

  branchForTask(task: TaskRow): string {
    return `harmonic/task-${task.id}`;
  }

  spawnHarness(
    task: TaskRow,
    harness: HarnessConfig,
    cwd: string,
    extraEnv: Record<string, string>,
    unattended: boolean,
  ): ChildProcess {
    const adapter = adapterFor(task.harness);
    const input = { model: task.model, cwd, sessionLogDir: harness.sessionLogDir, harnessEnv: harness.env, unattended };
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...harness.env,
      HARMONIC_MODEL: task.model,
      ...adapter.spawnEnv(input),
      ...extraEnv,
    };
    return this.deps.spawnProcessGroup(harness.command, [...harness.args, ...(adapter.spawnArgs?.(input) ?? [])], {
      cwd,
      env: env as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    }, `attempt harness for task ${task.id}`);
  }

  async prepareWorkspace(task: TaskRow, run: AttemptRow, resume = false): Promise<Workspace> {
    const workspace = await this.provision(task, run, resume);
    if (run.startOid == null) await this.captureStartOid(task, run, workspace.cwd);
    return workspace;
  }

  private async captureStartOid(task: TaskRow, run: AttemptRow, cwd: string): Promise<void> {
    await bestEffort(
      async () => {
        await this.deps.attempts.update(run.id, { startOid: await Git.revParse(cwd, 'HEAD') });
      },
      { op: 'runner.prepareWorkspace.startOid', level: 'warn', context: { taskId: task.id, attemptId: run.id, cwd } },
    );
  }

  private async childRepoStarts(task: TaskRow, resume: boolean): Promise<ChildRepoStart[]> {
    const starts: ChildRepoStart[] = [];
    for (const { path, baseOid } of task.repos ?? []) {
      if (path === HOME_REPO_PATH) continue;
      const dir = join(task.workingDir, path);
      starts.push({ dir, baseOid, dirty: resume ? false : await Git.isDirty(dir) });
    }
    return starts;
  }

  private async provision(task: TaskRow, run: AttemptRow, resume: boolean): Promise<Workspace> {
    if (task.isolationMode !== 'worktree') {
      const workspace: Workspace = { cwd: task.workingDir, env: {} };
      const resolved = await attempted(
        async () => ({
          baseRev: await Git.revParse(task.workingDir, 'HEAD'),
          startDirty: resume ? false : await Git.isDirty(task.workingDir),
        }),
        {
          op: 'runner.prepareWorkspace.baseRev',
          level: 'warn',
          notFoundIf: (err) =>
            err instanceof GitError && /unknown revision|ambiguous argument 'HEAD'|does not have any commits yet/i.test(err.stderr),
          context: { taskId: task.id, attemptId: run.id, workingDir: task.workingDir, resume },
        },
      );
      if (resolved.ok) {
        workspace.baseRev = resolved.value.baseRev;
        workspace.startDirty = resolved.value.startDirty;
      }
      workspace.childRepoStarts = await this.childRepoStarts(task, resume);
      return workspace;
    }
    const workspace = await this.provisionHomeWorktree(task, run, resume);
    workspace.childRepoStarts = await this.provisionChildWorktrees(task, run, workspace.cwd);
    return workspace;
  }

  private async provisionChildWorktrees(task: TaskRow, run: AttemptRow, path: string): Promise<ChildRepoStart[]> {
    const children = recordedChildWorktrees(task, path);
    if (children.length === 0) return [];
    const worktree = basename(path);
    const branch = this.branchForTask(task);
    let ready;
    try {
      ready = await ensureChildWorktrees(children, path, branch, (child, added) =>
        this.record(run, {
          event: 'worktree-created',
          worktree,
          repo: child.path,
          branch,
          baseBranch: added === 'from-base' ? child.baseBranch : null,
          fromExistingBranch: added === 'from-existing-branch',
        }),
      );
    } catch (err) {
      await this.record(run, { event: 'worktree-create-failed', worktree, branch, error: errorMessage(err) });
      throw err;
    }
    const starts: ChildRepoStart[] = [];
    for (const { worktreeDir, baseBranch, baseOid } of ready) {
      const forkPoint = await orFallback(
        () => Git.mergeBase(worktreeDir, baseBranch, 'HEAD'),
        { op: 'runner.prepareWorkspace.childForkPoint', level: 'warn', context: { taskId: task.id, attemptId: run.id, worktreeDir } },
        baseOid,
      );
      starts.push({ dir: worktreeDir, baseOid: forkPoint, dirty: false });
    }
    return starts;
  }

  private async provisionHomeWorktree(task: TaskRow, run: AttemptRow, resume: boolean): Promise<Workspace> {
    const path = this.worktreePathForTask(task);
    const worktree = basename(path);
    mkdirSync(this.deps.worktreesDir, { recursive: true });

    try {
      if ((await Git.clearUnusableWorktree(task.workingDir, path)) === 'discarded') await this.record(run, { event: 'worktree-discarded', worktree });
    } catch (err) {
      if (existsSync(path)) await this.record(run, notRemovedEvent(worktree, err));
      throw err;
    }

    if (resume) {
      const persisted = await this.deps.attempts.get(run.id);
      const branch = persisted.branch ?? this.branchForTask(task);
      const baseBranch = persisted.baseBranch ?? (await this.deps.mergeCoordinator.resolveBaseBranch(task));
      if (!existsSync(path)) {
        try {
          await Git.addWorktreeCheckout(task.workingDir, path, branch);
        } catch (err) {
          await this.record(run, { event: 'worktree-create-failed', worktree, branch, baseBranch, error: errorMessage(err) });
          throw err;
        }
        await this.record(run, { event: 'worktree-created', worktree, branch, baseBranch: null, fromExistingBranch: true });
      }
      return { cwd: path, env: {}, worktree: { repoDir: task.workingDir, path }, baseRev: baseBranch, startDirty: false };
    }

    const baseBranch = await this.deps.mergeCoordinator.resolveBaseBranch(task);
    const branch = this.branchForTask(task);
    if (existsSync(path)) {
      await this.deps.attempts.update(run.id, { branch, baseBranch });
      return { cwd: path, env: {}, worktree: { repoDir: task.workingDir, path }, baseRev: baseBranch, startDirty: false };
    }
    if (await Git.branchExists(task.workingDir, branch)) {
      try {
        await Git.addWorktreeCheckout(task.workingDir, path, branch);
      } catch (err) {
        await this.record(run, { event: 'worktree-create-failed', worktree, branch, baseBranch, error: errorMessage(err) });
        throw err;
      }
      await this.deps.attempts.update(run.id, { branch, baseBranch });
      await this.record(run, { event: 'worktree-created', worktree, branch, baseBranch: null, fromExistingBranch: true });
      return { cwd: path, env: {}, worktree: { repoDir: task.workingDir, path }, baseRev: baseBranch, startDirty: false };
    }
    if (parseIntegrationBranch(baseBranch) !== null && !(await Git.branchExists(task.workingDir, baseBranch))) {
      throw new EpicBaseNotReady(
        `Epic integration branch ${baseBranch} does not exist yet; it is cut/re-cut on the next tracker poll`,
      );
    }
    try {
      await Git.addWorktree(task.workingDir, path, branch, baseBranch);
    } catch (err) {
      await this.record(run, { event: 'worktree-create-failed', worktree, branch, baseBranch, error: errorMessage(err) });
      throw err;
    }
    await this.deps.attempts.update(run.id, { branch, baseBranch });
    await this.record(run, { event: 'worktree-created', worktree, branch, baseBranch, fromExistingBranch: false });
    return { cwd: path, env: {}, worktree: { repoDir: task.workingDir, path }, baseRev: baseBranch, startDirty: false };
  }

  async finalizeWorkspace(task: TaskRow, run: AttemptRow, attemptNumber: number, workspace: Workspace): Promise<void> {
    if (!workspace.worktree) return;
    const { repoDir, path } = workspace.worktree;
    const worktree = basename(path);
    const sessionRowId = (await this.deps.attempts.get(run.id)).sessionRowId;
    let retained = false;
    if (sessionRowId != null) {
      retained = await bestEffort(() => this.deps.sessionStore.bindWorktree(sessionRowId, repoDir, path, Date.now()), {
        op: 'runner.finalizeWorkspace.bindWorktree',
        level: 'error',
        notFoundLevel: 'info',
        context: { taskId: task.id, attemptId: run.id, attemptNumber, sessionRowId, repoDir, worktreePath: path },
      });
    }
    if (retained) {
      await this.record(run, { event: 'worktree-retained', worktree });
      return;
    }
    try {
      await removeTaskWorktree(repoDir, path);
      await this.record(run, { event: 'worktree-removed', worktree });
    } catch (err) {
      await this.record(run, notRemovedEvent(worktree, err));
    }
  }
}
