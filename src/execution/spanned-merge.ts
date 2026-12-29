import { join } from 'node:path';
import { HOME_REPO_PATH, type TaskRepo } from '../db/schema.js';
import { errorMessage } from '../error-handling.js';
import { forEachYielding } from '../reliability/yield.js';
import { finishInterruptedSync } from './base-checkout-sync.js';
import type { MergeIntoBaseOutcome } from './branch-merge.js';
import { Git, remoteTrackingRef } from './git.js';
import {
  buildMerge,
  MergeRefused,
  publishMerges,
  type ConflictResolveContext,
  type MergeBuildDeps,
  type MergePolicyOutcome,
  type MergeStepEvent,
  type PendingMerge,
} from './merge-policy.js';
import { withBaseCheckoutLock } from './repo-lock.js';
import { assertOwnRepo, ChildRepoUnusable } from './task-worktree.js';

export interface RepoMergeTarget {
  path: string;
  dir: string;
  baseBranch: string;
}

export interface SpannedMergeInput {
  homeDir: string;
  homeBase: string;
  branch: string;
  /** Merge and push this remote's branches, where a pod's work is, instead of the local ones. */
  remote?: string | undefined;
  repos: readonly TaskRepo[];
  conflictResolveTurns: number;
  noConflictTurnsReason: string | null;
  /** After a rebase, the branch tip no longer identifies the merge commits an interrupted publish made. */
  recordedMergeOidByRepoPath: ReadonlyMap<string, string>;
  runConflictTurn: (target: RepoMergeTarget, ctx: ConflictResolveContext) => Promise<void>;
  onStep: (repo: string, step: MergeStepEvent) => void;
  onPublished: (target: RepoMergeTarget) => Promise<void>;
}

type FailureReason = Extract<MergePolicyOutcome, { kind: 'escalated' }>['reason'];

const repoTitle = (path: string): string => (path === HOME_REPO_PATH ? 'Home Repo' : `Child Repo ${path}`);

const listTargets = (targets: readonly RepoMergeTarget[]): string => targets.map(({ path, baseBranch }) => `${repoTitle(path)} (into ${baseBranch})`).join(', ');

function repoBaseBranch({ path, baseBranch }: Pick<TaskRepo, 'path' | 'baseBranch'>, homeBase: string): string {
  if (path === HOME_REPO_PATH) return homeBase;
  if (baseBranch === null) throw new ChildRepoUnusable(path, 'it had no branch checked out when the Task started');
  return baseBranch;
}

class SpannedMerge {
  private readonly mergedEarlier: RepoMergeTarget[] = [];
  private readonly mergedNow: RepoMergeTarget[] = [];
  private readonly waiting: RepoMergeTarget[] = [];
  private readonly conflictedFiles = new Set<string>();
  private turnsUsed = 0;

  constructor(private readonly input: SpannedMergeInput) {}

  async run(): Promise<MergeIntoBaseOutcome> {
    const outcome = (await this.readProgress()) ?? (await this.buildAndPublish());
    for (const target of this.mergedNow) await this.input.onPublished(target);
    return outcome;
  }

  private async readProgress(): Promise<MergeIntoBaseOutcome | null> {
    let firstFailure: { path: string; message: string } | undefined;
    await forEachYielding(this.input.repos, async (repo) => {
      try {
        await this.readRepo(repo);
      } catch (error) {
        firstFailure ??= { path: repo.path, message: errorMessage(error) };
      }
    });
    return firstFailure ? this.fail(firstFailure.path, 'write-failed', firstFailure.message) : null;
  }

  private async readRepo(repo: TaskRepo): Promise<void> {
    const { homeDir, homeBase, remote, recordedMergeOidByRepoPath } = this.input;
    const { path } = repo;
    const dir = join(homeDir, path);
    assertOwnRepo(path, dir);
    const target = { path, dir, baseBranch: repoBaseBranch(repo, homeBase) };
    const base = remote === undefined ? target.baseBranch : await Git.fetchRemoteBranch(dir, remote, target.baseBranch);
    const { tip, pushed } = await this.taskTip(dir);
    if (tip !== null && (await Git.commitCount(dir, tip, '--not', base)) > 0) {
      if (!pushed) throw new Error(`${this.input.branch} has commits here but is missing on ${remote}. Push it, then retry`);
      this.waiting.push(target);
      return;
    }
    const recorded = recordedMergeOidByRepoPath.get(path);
    const mergeOid = (tip === null ? null : await Git.taskMergeCommit(dir, base, tip)) ?? (recorded !== undefined && (await Git.isAncestor(dir, base, recorded)) ? recorded : null);
    if (mergeOid === null) return;
    this.mergedEarlier.push(target);
    if (remote !== undefined) return;
    const syncedBeforeRecording = recorded === mergeOid;
    if (!syncedBeforeRecording) await this.finishSync(target, mergeOid);
  }

  private async taskTip(dir: string): Promise<{ tip: string | null; pushed: boolean }> {
    const { branch, remote } = this.input;
    if (remote === undefined) return { tip: branch, pushed: true };
    if ((await Git.remoteBranchTip(dir, remote, branch)) !== null) return { tip: await Git.fetchRemoteBranch(dir, remote, branch), pushed: true };
    return { tip: (await Git.branchExists(dir, branch)) ? branch : null, pushed: false };
  }

  private async finishSync({ path, dir, baseBranch }: RepoMergeTarget, mergeOid: string): Promise<void> {
    await withBaseCheckoutLock(dir, async () => {
      const checkoutDir = await Git.branchCheckedOutAt(dir, baseBranch);
      if (checkoutDir === null) return;
      const synced = await finishInterruptedSync(checkoutDir, mergeOid).catch((error: unknown) => ({ mergedPaths: [], keptPaths: [], error: errorMessage(error) }));
      if (synced) this.input.onStep(path, { step: 'checkout-synced', mergeOid, ...synced });
    });
  }

  private async buildAndPublish(): Promise<MergeIntoBaseOutcome> {
    const pending: PendingMerge[] = [];
    for (const target of this.waiting) {
      const built = await this.build(target);
      if ('outcome' in built) return built.outcome;
      pending.push(built.pending);
    }
    const published = await publishMerges(pending);
    if (published.kind === 'stopped') return this.fail(this.waiting[published.index]!.path, published.reason, published.message);
    const { homeDir, homeBase, branch, remote } = this.input;
    return {
      ok: true,
      mode: 'cas',
      oid: await Git.revParse(homeDir, remote === undefined ? homeBase : remoteTrackingRef(remote, homeBase)),
      baseBranch: homeBase,
      branch,
      repos: [...this.mergedEarlier, ...this.mergedNow].map(({ path, baseBranch }) => ({ path, baseBranch })),
      ...(this.turnsUsed > 0 ? { resolved: { turns: this.turnsUsed, files: [...this.conflictedFiles] } } : {}),
    };
  }

  private async build(target: RepoMergeTarget): Promise<{ pending: PendingMerge } | { outcome: MergeIntoBaseOutcome }> {
    const { path, dir, baseBranch } = target;
    const { branch, remote, conflictResolveTurns, onStep } = this.input;
    const deps = this.buildDeps(target);
    onStep(path, { step: 'started', baseBranch, taskBranch: branch });
    try {
      const built = await buildMerge({ baseDir: dir, baseBranch, taskBranch: branch, ...(remote === undefined ? {} : { remote }), conflictResolveTurns, postMergeCheck: false }, deps);
      if (built.kind === 'escalated') return { outcome: this.fail(path, built.reason, built.message) };
      const onMerged = (mergeOid: string): void => {
        this.mergedNow.push(target);
        onStep(path, { step: 'merged', mergeOid });
      };
      return { pending: { merge: built.merge, deps, onMerged } };
    } catch (error) {
      return { outcome: this.fail(path, error instanceof MergeRefused ? 'conflict' : 'write-failed', errorMessage(error)) };
    }
  }

  private buildDeps(target: RepoMergeTarget): MergeBuildDeps {
    const { path } = target;
    return {
      resolveConflictTurn: async (ctx) => {
        this.turnsUsed++;
        await this.input.runConflictTurn(target, ctx);
      },
      runPostMergeCheck: async () => ({ pass: true, output: '' }),
      onStep: (step) => {
        if (step.step === 'conflict') for (const file of step.paths) this.conflictedFiles.add(path === HOME_REPO_PATH ? file : `${path}/${file}`);
        this.input.onStep(path, step);
      },
    };
  }

  private fail(path: string, reason: FailureReason, message: string): MergeIntoBaseOutcome {
    this.input.onStep(path, { step: 'escalated', reason, message });
    const merged = [...this.mergedEarlier, ...this.mergedNow];
    const unmerged = this.waiting.filter((target) => !this.mergedNow.includes(target));
    const [did, didNot, redo] = this.input.remote === undefined ? ['Merged', 'Not merged', 'merges'] : ['Pushed', 'Not pushed', 'pushes'];
    const rest = unmerged.length === 0 ? '' : ` ${didNot}: ${listTargets(unmerged)}.`;
    const progress = merged.length === 0 ? 'Nothing was published.' : `${did}: ${listTargets(merged)}.${rest} Retry ${redo} only the rest.`;
    const unavailable = reason === 'conflict' && this.input.noConflictTurnsReason !== null ? `${this.input.noConflictTurnsReason} It cannot run the conflict resolution turn. ` : '';
    return {
      ok: false,
      reason: reason === 'conflict' ? 'conflict' : 'stale-base',
      detail: `${repoTitle(path)} stopped the merge. ${progress}\n${unavailable}${message}`,
      conflictedFiles: [...this.conflictedFiles],
    };
  }
}

export function mergeSpannedRepos(input: SpannedMergeInput): Promise<MergeIntoBaseOutcome> {
  return new SpannedMerge(input).run();
}
