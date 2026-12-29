import { join } from 'node:path';
import type { TrackerRef } from '../tracker/adapter.js';
import type { RoutingService } from '../domain/routing.js';
import type { ResolvedRoute } from '../domain/route.js';
import { Git } from './git.js';
import { bestEffort, errorMessage, reportFailure } from '../error-handling.js';
import type { AppConfig } from '../config.js';
import { HOME_REPO_PATH, type AttemptRow, type TaskRepo, type TaskRow } from '../db/schema.js';
import type { AttemptStore } from '../domain/attempts.js';
import type { EpicMergeEventStore, EpicTimelineStep } from '../domain/epic-merge-events.js';
import { runTimedCriticDrive } from '../verification/critic.js';
import { integrationBranchName } from './epic-coordinator.js';
import { withBaseCheckoutLock } from './repo-lock.js';
import { logger } from '../logger.js';
import {
  buildMerge,
  MergeRefused,
  publishMerge,
  publishMerges,
  runMergePolicy,
  type ConflictResolveContext,
  type MergeBuildDeps,
  type MergePolicyDeps,
  type MergePolicyOutcome,
  type MergeStepEvent,
  type PendingMerge,
  type PostMergeCheckResult,
} from './merge-policy.js';
import { spannedRepos } from './repo-diffs.js';
import { assertOwnRepo, ChildRepoUnusable, namingChildRepo } from './task-worktree.js';
import { forEachYielding } from '../reliability/yield.js';
import type { RunnerOptions } from './runner.js';
import type { RunnerEvents } from './runner-options.js';
import type { TaskArchive } from '../archive/task-archive.js';
import type { EnginePrompts } from '../domain/bundled-prompts.js';
import { resolveMergePrompts } from '../domain/setting-override.js';
import type { MergeIntoBaseOutcome } from './branch-merge.js';
import { renderConflictPrompt } from './prompt-assembly.js';

export const RESOLVE_TURN_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Thrown by {@link MergeCoordinator.resolveBaseBranch} when a worktree Attempt's base branch
 * cannot be resolved to a real branch name: the base repo is on a detached HEAD
 * and the Task carries no explicit `baseBranch`. `reason` tells the operator how
 * to fix it: reattach the base repo to a branch, or set the Task's base.
 */
export class BaseBranchUnresolved extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'BaseBranchUnresolved';
  }
}

/**
 * Thrown by {@link MergeCoordinator.resolveBaseBranch} and inside `Runner.prepareWorkspace`
 * when a worktree Attempt's resolved base is an Epic integration branch (`epic/<ref>`) that
 * does NOT currently exist. A transient condition: the Runner settles the Run back to `ready`
 * to be re-picked rather than escalating.
 */
export class EpicBaseNotReady extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'EpicBaseNotReady';
  }
}

export interface EpicIntegrationMergeInput {
  workspaceId: number;
  repoDir: string;
  epicRef: TrackerRef;
  defaultBranch: string;
  integrationBranch: string;
  runPostMergeCheck: (mergeOid: string, baseDir: string) => Promise<PostMergeCheckResult>;
}

interface RepoMergeTarget {
  path: string;
  dir: string;
  baseBranch: string;
}

type PublishFailureReason = Extract<MergePolicyOutcome, { kind: 'escalated' }>['reason'];

const repoTitle = (path: string): string => (path === HOME_REPO_PATH ? 'Home Repo' : `Child Repo ${path}`);

const listTargets = (targets: readonly RepoMergeTarget[]): string => targets.map(({ path, baseBranch }) => `${repoTitle(path)} (into ${baseBranch})`).join(', ');

export interface MergeCoordinatorDeps {
  getConfig: () => AppConfig;
  prompts: () => EnginePrompts;
  attempts: AttemptStore;
  epicMergeEvents: EpicMergeEventStore;
  criticDrive: RunnerOptions['criticDrive'];
  archive?: TaskArchive | undefined;
  onAttemptEvent?: RunnerEvents['onAttemptEvent'];
  getWorkspace?: RunnerOptions['getWorkspace'];
  postMerge: RunnerOptions['postMerge'];
  listWorkingTasks: () => Promise<TaskRow[]>;
  routing: Pick<RoutingService, 'epicRoute' | 'ticketRoute'>;
  onEpicMergeStep: (payload: { workspaceId: number; epicRef: TrackerRef }) => void;
}

export class MergeCoordinator {
  constructor(private readonly deps: MergeCoordinatorDeps) {}

  /**
   * The candidate commit an operator Accept would merge: a worktree Attempt's
   * branch tip once it has commits ahead of its base, or a direct Attempt's
   * captured `verifiedHeadOid`. Null means there is nothing to accept.
   */
  async candidateHead(task: TaskRow, run: AttemptRow): Promise<string | null> {
    if (task.isolationMode === 'worktree') {
      if (!run.branch || !run.baseBranch) return null;
      const repos = spannedRepos(task) ?? [{ path: HOME_REPO_PATH, baseBranch: run.baseBranch }];
      for (const { path, baseBranch } of repos) {
        const dir = join(task.workingDir, path);
        const base = path === HOME_REPO_PATH ? run.baseBranch : baseBranch;
        if (base !== null && (await Git.commitsAhead(dir, base, run.branch)) > 0) return await Git.revParse(dir, run.branch);
      }
      return null;
    }
    return run.verifiedHeadOid ?? null;
  }

  async resolveBaseBranch(task: TaskRow): Promise<string> {
    if (task.mapRef !== null) {
      const branch = integrationBranchName(task.mapRef);
      if (task.baseBranch === branch) return branch;
      if (await Git.branchExists(task.workingDir, branch)) {
        throw new EpicBaseNotReady(
          `task ${task.id} is an Epic member (${branch}) whose base is not yet its integration branch ` +
            `(currently ${task.baseBranch ?? 'unassigned'}); it is retargeted on the next tracker poll — retry shortly`,
        );
      }
    }
    if (task.baseBranch) return task.baseBranch;
    const branch = await Git.symbolicBranch(task.workingDir);
    if (branch) return branch;
    await Git.assertRepo(task.workingDir);
    throw new BaseBranchUnresolved(
      `base repo ${task.workingDir} is on a detached HEAD with no current branch, and the Task has no explicit base branch; ` +
        'reattach the base repo to a branch (e.g. `git checkout <branch>`) or set an explicit base branch on the Task, then retry',
    );
  }

  /**
   * Integrate an Epic's `epic/<ref>` branch into the default branch under the
   * one merge policy. The conflict turn's harness/model is the Epic's own
   * Routing Label, else the Workspace/global default. Escalation is returned to the caller, which owns
   * the Epic-level escalation surface, rather than settled here.
   */
  async mergeEpicIntegration(input: EpicIntegrationMergeInput): Promise<MergePolicyOutcome> {
    const config = this.deps.getConfig();
    const epicAttempt = (await this.deps.attempts.listForEpic({ workspaceId: input.workspaceId, epicRef: input.epicRef })).at(-1);
    const host = (await this.deps.listWorkingTasks()).find((task) => task.baseBranch === input.integrationBranch);
    const route = await this.deps.routing.epicRoute(input.workspaceId, input.epicRef);
    const deps: MergePolicyDeps = {
      resolveConflictTurn: async (ctx) => {
        try {
          if (!route.ok) {
            logger.warn('epic conflict turn skipped: harness not configured', { epicRef: input.epicRef, harness: route.harness, routingLabel: route.label ?? '' });
            return;
          }
          const { harness: harnessId, model, config: harness } = route;
          const drive = this.deps.criticDrive;
          const merge = resolveMergePrompts(await this.deps.getWorkspace?.(input.workspaceId), config);
          const prompt = renderConflictPrompt(merge.epicConflictPrompt, this.deps.prompts(), { ...ctx, repoDir: input.repoDir });
          const archived = await this.deps.archive?.appendResolutionPrompt({ workspaceId: input.workspaceId, epicRef: input.epicRef }, epicAttempt?.number ?? 1, 'epic-conflict', ctx.turn, prompt);
          if (epicAttempt) await this.recordAttemptEvent(epicAttempt.id, { event: 'merge-conflict-resolve', turn: ctx.turn, ...archived });
          else if (archived) persistStep({ step: 'resolver-prompt', kind: 'merge-conflict', turn: ctx.turn, attempt: 1, ...archived });
          const request = {
            harness,
            harnessId,
            model,
            cwd: ctx.baseDir,
            prompt,
            timeoutMs: RESOLVE_TURN_TIMEOUT_MS,
          };
          if (epicAttempt) {
            await runTimedCriticDrive(drive, request, (ms) => this.deps.attempts.addAgentDuration(epicAttempt.id, ms));
          } else {
            await drive.run(request);
          }
        } catch (err) {
          reportFailure(err, {
            op: 'runner.mergeEpicIntegration.resolveConflictTurn',
            level: 'warn',
            context: {
              workspaceId: input.workspaceId,
              epicRef: input.epicRef,
              turn: ctx.turn,
              baseBranch: ctx.baseBranch,
              taskBranch: ctx.taskBranch,
              unmergedPaths: ctx.unmergedPaths.length,
              harnessId: route.harness,
              ...(route.ok ? { model: route.model } : {}),
            },
          });
        }
      },
      runPostMergeCheck: input.runPostMergeCheck,
      escalate: async () => {},
      onStep: (step) => persistStep(step),
    };
    let persistChain: Promise<unknown> = Promise.resolve();
    const persistStep = (step: EpicTimelineStep): void => {
      persistChain = persistChain
        .then(async () => {
          await this.deps.epicMergeEvents.append(input.workspaceId, input.epicRef, step);
          this.deps.onEpicMergeStep({ workspaceId: input.workspaceId, epicRef: input.epicRef });
        })
        .catch((err) => logger.warn('epic merge step persist failed', { error: err instanceof Error ? err.message : String(err) }));
    };
    const conflictResolveTurns = host?.conflictResolveTurns ?? config.defaults.conflictResolveTurns;
    const outcome = await runMergePolicy(
      {
        baseDir: input.repoDir,
        baseBranch: input.defaultBranch,
        taskBranch: input.integrationBranch,
        conflictResolveTurns,
        postMergeCheck: config.merge.postMergeCheck,
      },
      deps,
    );
    await persistChain;
    if (outcome.kind === 'merged') {
      await this.deps.postMerge?.({ repoDir: input.repoDir, baseBranch: input.defaultBranch });
    }
    if (outcome.kind === 'escalated' && outcome.reason === 'conflict' && conflictResolveTurns > 0 && !route.ok) {
      return { ...outcome, message: `${route.reason} It cannot run the conflict resolution turn. ${outcome.message}` };
    }
    return outcome;
  }

  async mergeTicket(task: TaskRow, run: AttemptRow): Promise<MergeIntoBaseOutcome> {
    const spanned = spannedRepos(task);
    if (spanned) return this.mergeSpannedRepos(task, run, spanned);
    const repoDir = task.workingDir;
    const baseBranch = run.baseBranch!;
    const branch = run.branch!;
    const deps: MergeBuildDeps = {
      resolveConflictTurn: async () => {},
      runPostMergeCheck: async () => ({ pass: true, output: '' }),
    };
    const branchTip = await Git.revParse(repoDir, branch);
    const built = await buildMerge({ baseDir: repoDir, baseBranch, taskBranch: branchTip, conflictResolveTurns: 0, postMergeCheck: false }, deps).catch((err: unknown) => {
      if (err instanceof MergeRefused) return { kind: 'refused' as const, rawOutput: err.message };
      throw err;
    });
    if (built.kind !== 'built') return this.resolveTicketConflict(task, run, built.rawOutput);
    const outcome = await withBaseCheckoutLock(repoDir, async (): Promise<MergePolicyOutcome | { kind: 'refused-dirty-base' }> => {
      const checkoutDir = await Git.branchCheckedOutAt(repoDir, baseBranch);
      if (checkoutDir !== null && (await Git.isDirty(checkoutDir))) return { kind: 'refused-dirty-base' };
      return publishMerge(built.merge, deps);
    });
    if (outcome.kind === 'merged') return { ok: true, mode: 'cas', oid: outcome.mergeOid, baseBranch, branch };
    if (outcome.kind === 'refused-dirty-base') {
      return { ok: false, reason: 'fallback-pr-manual', detail: `target branch '${baseBranch}' checkout has uncommitted changes; merge via PR/manual` };
    }
    if (outcome.reason === 'conflict') return this.resolveTicketConflict(task, run, outcome.message);
    return { ok: false, reason: 'target-advanced', detail: outcome.message };
  }

  /**
   * Publish nothing until every changed repo's merge is built (ADR-0060). A repo whose base already holds the
   * branch is skipped, so a rerun after an interrupted publish does only the rest.
   */
  private async mergeSpannedRepos(task: TaskRow, run: AttemptRow, repos: readonly TaskRepo[]): Promise<MergeIntoBaseOutcome> {
    const branch = run.branch!;
    const homeBase = run.baseBranch!;
    const { merged, unmerged } = await this.repoMergeProgress(task, branch, homeBase, repos);
    const events = this.mergeStepRecorder(run);
    const conflictedFiles = new Set<string>();
    let turnsUsed = 0;
    const route = await this.deps.routing.ticketRoute(task);
    const conflictResolveTurns = route.ok ? task.conflictResolveTurns : 0;

    const fail = (target: RepoMergeTarget, reason: PublishFailureReason, message: string): MergeIntoBaseOutcome => {
      events.record(target.path, { step: 'escalated', reason, message });
      const unroutable = !route.ok && reason === 'conflict' && task.conflictResolveTurns > 0 ? `${route.reason} It cannot run the conflict resolution turn. ` : '';
      const rest = unmerged.filter((other) => !merged.includes(other));
      const progress = merged.length === 0 ? 'Nothing was published.' : `Merged: ${listTargets(merged)}. Not merged: ${listTargets(rest)}. Retry merges only the rest.`;
      return { ok: false, reason: reason === 'conflict' ? 'conflict' : 'stale-base', detail: `${repoTitle(target.path)} stopped the merge. ${progress}\n${unroutable}${message}`, conflictedFiles: [...conflictedFiles] };
    };

    const publish = async (): Promise<MergeIntoBaseOutcome> => {
      const pending: PendingMerge[] = [];
      for (const target of unmerged) {
        const { path, dir, baseBranch } = target;
        const deps: MergeBuildDeps = {
          resolveConflictTurn: async (ctx) => {
            turnsUsed++;
            if (route.ok) await this.runConflictTurn(task, run, route, { ...ctx, repoDir: dir }, path);
          },
          runPostMergeCheck: async () => ({ pass: true, output: '' }),
          onStep: (step) => {
            if (step.step === 'conflict') for (const file of step.paths) conflictedFiles.add(path === HOME_REPO_PATH ? file : `${path}/${file}`);
            events.record(path, step);
          },
        };
        events.record(path, { step: 'started', baseBranch, taskBranch: branch });
        const built = await buildMerge({ baseDir: dir, baseBranch, taskBranch: branch, conflictResolveTurns, postMergeCheck: false }, deps).catch((error: unknown) => ({
          kind: 'escalated' as const,
          reason: error instanceof MergeRefused ? ('conflict' as const) : ('write-failed' as const),
          message: errorMessage(error),
        }));
        if (built.kind === 'escalated') return fail(target, built.reason, built.message);
        pending.push({
          merge: built.merge,
          deps,
          onMerged: (mergeOid) => {
            merged.push(target);
            events.record(path, { step: 'merged', mergeOid });
          },
        });
      }
      const published = await publishMerges(pending);
      if (published.kind === 'stopped') return fail(unmerged[published.index]!, published.reason, published.message);
      return {
        ok: true,
        mode: 'cas',
        oid: await Git.revParse(task.workingDir, homeBase),
        baseBranch: homeBase,
        branch,
        repos: merged.map(({ path, baseBranch }) => ({ path, baseBranch })),
        ...(turnsUsed > 0 ? { resolved: { turns: turnsUsed, files: [...conflictedFiles] } } : {}),
      };
    };

    const outcome = await publish();
    await events.settled();
    for (const { dir, baseBranch } of unmerged.filter((target) => merged.includes(target))) {
      await bestEffort(() => this.deps.postMerge?.({ repoDir: dir, baseBranch }), { op: 'runner.mergeSpannedRepos.postMerge', level: 'warn', context: { taskId: task.id, repoDir: dir } });
    }
    return outcome;
  }

  private async repoMergeProgress(task: TaskRow, branch: string, homeBase: string, repos: readonly TaskRepo[]): Promise<{ merged: RepoMergeTarget[]; unmerged: RepoMergeTarget[] }> {
    const merged: RepoMergeTarget[] = [];
    const unmerged: RepoMergeTarget[] = [];
    await forEachYielding(repos, async ({ path, baseBranch: recordedBase }) => {
      const dir = join(task.workingDir, path);
      const baseBranch = path === HOME_REPO_PATH ? homeBase : recordedBase;
      assertOwnRepo(path, dir);
      if (baseBranch === null) throw new ChildRepoUnusable(path, 'it had no branch checked out when the Task started');
      const target = { path, dir, baseBranch };
      const read = async (): Promise<void> => {
        if ((await Git.commitCount(dir, branch, '--not', baseBranch)) > 0) unmerged.push(target);
        else if ((await Git.taskMergeCommit(dir, baseBranch, branch)) !== null) merged.push(target);
      };
      await (path === HOME_REPO_PATH ? read() : namingChildRepo(path, read));
    });
    return { merged, unmerged };
  }

  private mergeStepRecorder(run: AttemptRow): { record: (repo: string, step: MergeStepEvent) => void; settled: () => Promise<void> } {
    let chain: Promise<void> = Promise.resolve();
    return {
      record: (repo, step) => {
        chain = chain.then(() => this.recordAttemptEvent(run.id, { event: 'merge-step', repo, step }));
      },
      settled: () => chain,
    };
  }

  private async runConflictTurn(task: TaskRow, run: AttemptRow, route: Extract<ResolvedRoute, { ok: true }>, ctx: ConflictResolveContext & { repoDir: string }, repo?: string): Promise<void> {
    try {
      const prompt = renderConflictPrompt(this.deps.getConfig().merge.conflictPrompt, this.deps.prompts(), ctx);
      const archived = await this.deps.archive?.appendResolutionPrompt(task, run.number, 'task-conflict', ctx.turn, prompt);
      const payload = { event: 'merge-conflict-resolve', turn: ctx.turn, ...(repo === undefined ? {} : { repo }), ...archived };
      const event = await this.deps.attempts.appendEvent(run.id, { type: 'lifecycle', payload });
      this.deps.onAttemptEvent?.(event);
      await runTimedCriticDrive(
        this.deps.criticDrive,
        { harness: route.config, harnessId: route.harness, model: route.model, cwd: ctx.baseDir, prompt, timeoutMs: RESOLVE_TURN_TIMEOUT_MS },
        (ms) => this.deps.attempts.addAgentDuration(run.id, ms),
      );
    } catch (err) {
      reportFailure(err, { op: 'runner.resolveTicketConflict.turn', level: 'warn', context: { taskId: task.id, attemptId: run.id, turn: ctx.turn } });
    }
  }

  /**
   * Retry a Ticket branch merge that conflicted: up to `task.conflictResolveTurns`
   * agent resolve turns, each followed by a merge re-check. Caller must not hold
   * the base-checkout lock (the policy takes it to publish).
   */
  async resolveTicketConflict(task: TaskRow, run: AttemptRow, conflictDetail: string): Promise<MergeIntoBaseOutcome> {
    const turns = task.conflictResolveTurns;
    if (turns <= 0) return { ok: false, reason: 'conflict', detail: conflictDetail };
    const baseBranch = run.baseBranch!;
    const branch = run.branch!;
    const route = await this.deps.routing.ticketRoute(task);
    if (!route.ok) return { ok: false, reason: 'conflict', detail: `${route.reason} It cannot run the conflict resolution turn. ${conflictDetail}` };
    const files = new Set<string>();
    let turnsUsed = 0;
    const deps: MergePolicyDeps = {
      resolveConflictTurn: async (ctx) => {
        turnsUsed = ctx.turn;
        ctx.unmergedPaths.forEach((path) => files.add(path));
        await this.runConflictTurn(task, run, route, { ...ctx, repoDir: task.workingDir });
      },
      runPostMergeCheck: async () => ({ pass: true, output: '' }),
      escalate: async () => {},
    };
    const outcome = await runMergePolicy({ baseDir: task.workingDir, baseBranch, taskBranch: branch, conflictResolveTurns: turns, postMergeCheck: false }, deps);
    const conflictedFiles = [...files];
    if (outcome.kind === 'merged') {
      await this.deps.postMerge?.({ repoDir: task.workingDir, baseBranch });
      return { ok: true, mode: 'cas', oid: outcome.mergeOid, baseBranch, branch, resolved: { turns: turnsUsed, files: conflictedFiles } };
    }
    return { ok: false, reason: outcome.reason === 'conflict' ? 'conflict' : 'stale-base', detail: outcome.message, conflictedFiles };
  }

  private async recordAttemptEvent(attemptId: number, payload: Record<string, unknown>): Promise<void> {
    try {
      const event = await this.deps.attempts.appendEvent(attemptId, { type: 'lifecycle', payload });
      this.deps.onAttemptEvent?.(event);
    } catch (err) {
      logger.warn('merge attempt event failed', { attemptId, error: err instanceof Error ? err.message : String(err) });
    }
  }
}
