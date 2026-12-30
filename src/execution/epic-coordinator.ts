import type { TrackerRef } from '../tracker/adapter.js';
import { Git } from './git.js';
import { withEphemeralMergeWorktree } from './ephemeral-merge-worktree.js';
import type { MergePolicyOutcome } from './merge-policy.js';
import { decideEpicIntegrate, reduceMemberState, type MemberMergeState } from '../domain/epic-integrate-decision.js';
import type { VerificationDecision } from '../verification/combine.js';
import { logger } from '../logger.js';
import { errorMessage, type FireAndForget } from '../error-handling.js';
import { EpicOperations } from './epic-operations.js';
import { HOME_REPO_PATH, type TaskRepo, type TaskRow } from '../db/schema.js';
import { forEachYielding } from '../reliability/yield.js';
import type { TaskService } from '../domain/tasks.js';
import { deriveLeafEpics, type DerivedEpic } from '../domain/epic-derivation.js';
import type { Ticket } from '../tracker/adapter.js';
import { persistedTickets } from '../tracker/persisted.js';
import { childRepoPaths } from './task-worktree.js';
import { mergeIntoBase, type MergeIntoBaseArgs, type MergeIntoBaseOutcome } from './branch-merge.js';
import { ensureChildEpicBranch, epicChildRepos, epicTaskRepos, hasUnmergedEpicWork, integrationBranchName, parseIntegrationBranch, retireChildEpicBranches, type EpicRepo } from './epic-repos.js';
import { withBaseCheckoutLock, withRepoLock } from './repo-lock.js';
import type { EpicBranchStep } from '../domain/epic-merge-events.js';
import { unpublishEpicBranch } from './epic-publication.js';

export { integrationBranchName, parseIntegrationBranch, reduceMemberState };

export const DEFAULT_EPIC_OPERATION_TIMEOUT_MS = 4 * 60 * 60_000;

/** Reject if `work` outruns `ms`, so a hung verify/integrate can never pin the
 * per-Epic in-flight guard forever. Best-effort: the timeout frees the guard and
 * escalates; it cannot abort the orphaned work, only stop waiting on it. */
function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export type EpicBaseGate = 'ready' | 'missing' | 'stale';

/** The slice of {@link Git} used by Epic branch lifecycle, refresh, and integration. */
export interface EpicGit {
  branchExists(dir: string, name: string): Promise<boolean>;
  revParse(dir: string, rev: string): Promise<string>;
  /** The default branch the integration branch integrates into, or `null` on a detached HEAD. */
  symbolicBranch(dir: string): Promise<string | null>;
  /** Whether `branch` is already merged into `baseBranch` (an ancestor of its tip). */
  isAncestor(dir: string, baseBranch: string, branch: string): Promise<boolean>;
  /** Whether merging `branch` into `baseBranch` adds no net content — the work is
   * already integrated even when a squash/rebase rewrote its commits so the tip is
   * not a literal ancestor. Heavier than {@link isAncestor} (a real 3-way merge). */
  isContentContained(dir: string, baseBranch: string, branch: string): Promise<boolean>;
  createBranch(dir: string, name: string, startPoint: string): Promise<unknown>;
  deleteBranch(dir: string, name: string): Promise<unknown>;
  branchCheckedOutAt(dir: string, branch: string): Promise<string | null>;
  taskMergeCommit(dir: string, baseBranch: string, branch: string): Promise<string | null>;
}

/** Run a whole-Epic Verification against the integration branch's tip OID and
 * fold the verifiers' verdicts into a single decision. */
export type EpicVerify = (args: { repoDir: string; epicRef: TrackerRef; verifiedHeadOid: string }) => Promise<VerificationDecision>;

/** Start the resolver only after an Epic verification fails.  The resolver owns
 * its own Attempt and leaves the integration branch ready for the next poll's
 * full verification pass. */
export type EpicResolve = (args: {
  repoDir: string;
  epicRef: TrackerRef;
  title?: string;
  body?: string;
  url?: string;
  verifiedHeadOid: string;
  verification: VerificationDecision;
  /** Operator feedback supplied when resuming an escalated Epic. */
  guidance?: string;
  continuation?: 'continue' | 'fresh';
  continuationSessionId?: string;
  continuationSessionRowId?: number;
}) => Promise<void>;

/** Merge the Epic's integration branch into the default branch under the one
 * merge policy: `git merge --no-ff` under the base repo mutex, bounded agentic
 * resolve turns, the deterministic post-merge check, and `git revert -m 1` on red.
 * A moved base is reconciled by the merge commit and never detected, so the
 * outcome is only `merged` or `escalated` (conflict / red post-merge check). */
export type EpicIntegrate = (args: {
  repoDir: string;
  epicRef: TrackerRef;
  defaultBranch: string;
  integrationBranch: string;
}) => Promise<MergePolicyOutcome>;

export type EpicRunWorkflow = (args: {
  repoDir: string;
  epicRef: TrackerRef;
  title?: string | undefined;
  body?: string | undefined;
  url?: string | undefined;
  defaultBranch: string;
  integrationBranch: string;
  verifiedHeadOid: string;
  spannedRepos: TaskRepo[] | null;
  guidance?: string | undefined;
  continuation?: 'continue' | 'fresh' | undefined;
  onPhase?: ((phase: 'verifying' | 'merging') => void) | undefined;
}) => Promise<EpicWorkflowOutcome>;

export type EpicWorkflowOutcome = { kind: 'integrated'; mergeOid: string | null } | { kind: 'escalated'; reason: string };

/** The retained whole-Epic Verification status for the operator read model:
 * `pending` while a verify is in flight, `pass`/`fail` for the last completed
 * attempt's verdict, `null` when none has run for the current integration branch.
 * In-memory only. */
export type EpicVerificationStatus = 'pass' | 'fail' | 'pending' | null;

/** An Epic offered for a integrate attempt, reduced from the poll's derived Epic and
 * its members' mirrored Task states. */
export interface EpicIntegrateTarget {
  ref: TrackerRef;
  title?: string;
  body?: string;
  url?: string;
  /** Each member's reduced merge state. An empty array decides `noop` and never
   * integrates. */
  members: MemberMergeState[];
  /** The Epic's member refs, snapshotted onto the stored Epic record at integration.
   * Absent ⇒ an empty snapshot. */
  memberRefs?: TrackerRef[];
  /** Every member is a direct-isolation mirrored Task: this Epic completes in
   * place rather than merging, whether or not a leftover `epic/<ref>` exists.
   * Defaults `false`. */
  inPlace?: boolean;
  /** The name of a leftover `epic/<ref>` that still exists despite `inPlace` —
   * never touched, only reported so the operator knows it is there. */
  leftBranch?: string;
}

function withEpicTitle(title: string | undefined): { epicTitle?: string } {
  return title === undefined ? {} : { epicTitle: title };
}

/** Persist a completed Epic integration onto its stored record: the merge-commit
 * hash (null for a no-op finish where the branch already matched base) and the
 * member-ref snapshot. */
export type EpicRecordIntegration = (input: {
  epicRef: TrackerRef;
  mergeCommit: string | null;
  memberRefs: TrackerRef[];
}) => Promise<void>;

/** Persist the point at which the whole-Epic verification and merge gate starts. */
export type EpicMarkIntegrating = (epicRef: TrackerRef) => Promise<void>;

export type EpicIntegrateOutcome =
  | { status: 'integrated'; oid: string }
  | { status: 'blocked'; reason: string }
  | { status: 'waiting'; reason: string }
  | { status: 'escalated'; reason: string }
  | { status: 'noop'; reason: string }
  /** A integrate attempt for this Epic is already in flight; the caller re-submits next poll. */
  | { status: 'busy' };

const STICKY_ESCALATION_HOLD_REASON = 'already escalated for this member state; awaiting operator or a state change';

export class EpicCoordinator {
  private readonly repoDir: string;
  private readonly git: Pick<EpicGit, 'branchExists' | 'revParse' | 'symbolicBranch' | 'isAncestor' | 'isContentContained'>;
  private readonly runWorkflow: EpicRunWorkflow;
  private readonly syncPublished: ((epicRef: TrackerRef) => Promise<void>) | undefined;
  private readonly retire: (epicRef: TrackerRef) => Promise<void>;
  private readonly escalateFn: (epicRef: TrackerRef, reason: string) => void;
  private readonly onError: (msg: string) => void;
  private readonly operations: EpicOperations;
  private readonly recordIntegrationFn: EpicRecordIntegration | undefined;
  private readonly markIntegratingFn: EpicMarkIntegrating | undefined;
  private readonly onIntegrated: ((event: { epicRef: TrackerRef }) => void) | undefined;
  private readonly epicStateFn: ((epicRef: TrackerRef) => Promise<'open' | 'integrating' | 'integrated' | null>) | undefined;
  private readonly onCompletedInPlace: ((event: { epicRef: TrackerRef; baseBranch: string; leftBranch?: string }) => void) | undefined;
  private readonly resolvingRefresh: ((epicRef: TrackerRef) => string | null) | undefined;

  private readonly inFlight = new Set<TrackerRef>();

  private readonly settledEscalated = new Map<TrackerRef, string>();

  private readonly lastVerification = new Map<TrackerRef, Exclude<EpicVerificationStatus, null>>();

  private readonly lastVerifyAttemptAt = new Map<TrackerRef, number>();

  private readonly resumes = new Map<TrackerRef, { guidance: string; continuation: 'continue' | 'fresh' }>();

  /** The phase and start time of an in-flight attempt's current long operation,
   * so a stuck integrate surfaces as e.g. "verifying (18m)" rather than a bare,
   * unexplained "merging". Only meaningful while {@link inFlight} holds the ref. */
  private readonly phaseInFlight = new Map<TrackerRef, { phase: 'verifying' | 'merging'; since: number }>();

  private readonly now: () => number;
  private readonly verifyBackoffMs: number;
  private readonly operationTimeoutMs: number;

  constructor(deps: {
    /** The base repo owning `epic/<ref>` — the Workspace's working directory. */
    repoDir: string;
    git?: Pick<EpicGit, 'branchExists' | 'revParse' | 'symbolicBranch' | 'isAncestor' | 'isContentContained'>;
    runWorkflow: EpicRunWorkflow;
    syncPublished?: (epicRef: TrackerRef) => Promise<void>;
    /** Retire the integration branch after a successful integrate. */
    retire: (epicRef: TrackerRef) => Promise<void>;
    /** Epic-level escalation surface (verify fail/inconclusive or integrate failure). */
    escalate: (epicRef: TrackerRef, reason: string) => void;
    /** Injected clock for the hard backoff; default `Date.now`. */
    now?: () => number;
    /** Minimum gap between whole-Epic verify+integrate attempts per Epic; default 60s. */
    verifyBackoffMs?: number;
    /** Upper bound on a single whole-Epic verify or integrate before it is abandoned
     * and the Epic escalated, so a hung operation can never wedge the poll loop;
     * default {@link DEFAULT_EPIC_OPERATION_TIMEOUT_MS}. */
    operationTimeoutMs?: number;
    onError?: (msg: string) => void;
    operations?: EpicOperations;
    /** Persist the integration snapshot onto the stored Epic record; absent ⇒ nothing is recorded. */
    recordIntegration?: EpicRecordIntegration;
    /** Persist the non-terminal integrating lifecycle state before whole-Epic verification. */
    markIntegrating?: EpicMarkIntegrating;
    /** Notify clients after the integrated Epic has a durable record. */
    onIntegrated?: (event: { epicRef: TrackerRef }) => void;
    /** The stored Epic lifecycle state, for `complete`'s idempotency check. */
    epicState?: (epicRef: TrackerRef) => Promise<'open' | 'integrating' | 'integrated' | null>;
    /** Notify clients that an in-place Epic settled without an Integration branch. */
    onCompletedInPlace?: (event: { epicRef: TrackerRef; baseBranch: string; leftBranch?: string }) => void;
    /** Describes the Epic's in-flight refresh corrective turn, which integration waits for; `null` when none runs. */
    resolvingRefresh?: (epicRef: TrackerRef) => string | null;
  }) {
    this.repoDir = deps.repoDir;
    this.git = deps.git ?? Git;
    this.runWorkflow = deps.runWorkflow;
    this.syncPublished = deps.syncPublished;
    this.retire = deps.retire;
    this.escalateFn = deps.escalate;
    this.now = deps.now ?? (() => Date.now());
    this.verifyBackoffMs = deps.verifyBackoffMs ?? 60_000;
    this.operationTimeoutMs = deps.operationTimeoutMs ?? DEFAULT_EPIC_OPERATION_TIMEOUT_MS;
    this.onError = deps.onError ?? logger.error;
    this.operations = deps.operations ?? new EpicOperations();
    this.recordIntegrationFn = deps.recordIntegration;
    this.markIntegratingFn = deps.markIntegrating;
    this.onIntegrated = deps.onIntegrated;
    this.epicStateFn = deps.epicState;
    this.onCompletedInPlace = deps.onCompletedInPlace;
    this.resolvingRefresh = deps.resolvingRefresh;
  }

  /**
   * Attempt a whole-Epic integrate for `target`. Idempotent and
   * re-entrancy-safe: an in-flight attempt for the same Epic returns `busy`.
   */
  async submit(target: EpicIntegrateTarget): Promise<EpicIntegrateOutcome> {
    if (this.inFlight.has(target.ref)) return { status: 'busy' };
    this.inFlight.add(target.ref);
    try {
      if (target.inPlace) return await this.attemptInPlace(target);
      const existing = this.operations.has({ repoDir: this.repoDir, epicRef: target.ref });
      if (!existing && !(await this.git.branchExists(this.repoDir, integrationBranchName(target.ref)))) {
        return await this.attempt(target);
      }
      return await this.operations.run({
        repoDir: this.repoDir,
        epicRef: target.ref,
        ...withEpicTitle(target.title),
        type: 'integrate',
        attributes: { 'epic.integration_branch': integrationBranchName(target.ref) },
        work: () => this.attempt(target),
      });
    } finally {
      this.inFlight.delete(target.ref);
      this.phaseInFlight.delete(target.ref);
    }
  }

  private async attemptInPlace(target: EpicIntegrateTarget): Promise<EpicIntegrateOutcome> {
    const gate = decideEpicIntegrate({ integrationExists: false, members: target.members, verification: null, inPlace: true });
    switch (gate.action) {
      case 'noop':
        this.operations.complete({ repoDir: this.repoDir, epicRef: target.ref });
        return { status: 'noop', reason: gate.reason };
      case 'wait':
        return { status: 'waiting', reason: gate.reason };
      case 'blocked':
        this.operations.fail({ repoDir: this.repoDir, epicRef: target.ref, reason: gate.reason });
        return { status: 'blocked', reason: gate.reason };
      case 'complete':
        return await this.completeInPlace(target);
      default:
        return { status: 'noop', reason: gate.reason };
    }
  }

  private async attempt(target: EpicIntegrateTarget): Promise<EpicIntegrateOutcome> {
    const branch = integrationBranchName(target.ref);
    const integrationExists = await this.git.branchExists(this.repoDir, branch);
    if (!integrationExists) {
      this.forget(target.ref);
    }

    const stopped = this.stopBeforeVerify(target, integrationExists);
    if (stopped) return stopped;

    const defaultBranch = await this.git.symbolicBranch(this.repoDir);
    if (defaultBranch === null) {
      return { status: 'waiting', reason: 'default branch is detached; deferring the integrate' };
    }

    const blocked = await this.syncOrBlock(target.ref, branch);
    if (blocked) return blocked;

    const children = await epicChildRepos(this.repoDir, target.ref);
    const unmerged = await this.unmergedRepos(defaultBranch, children, branch);
    if (unmerged.length === 0) return await this.retireContained(target, branch);
    const detached = unmerged.find(({ baseBranch }) => baseBranch === null);
    if (detached) {
      const reason = `Child Repo ${detached.path} is on a detached HEAD, so ${branch} has no base to merge into; deferring the integrate`;
      logger.warn(`epic ${target.ref}: ${reason}`);
      return { status: 'waiting', reason };
    }

    if (this.settledEscalated.get(target.ref) === this.signatureOf(target.members)) {
      return { status: 'escalated', reason: STICKY_ESCALATION_HOLD_REASON };
    }

    if (this.backingOff(target.ref)) return { status: 'waiting', reason: 'whole-Epic verify+integrate backoff active; deferring this poll' };

    if (await this.addNothing(unmerged, branch)) return await this.retireContained(target, branch);

    const verifiedHeadOid = await this.git.revParse(this.repoDir, branch);
    const spannedRepos = await epicTaskRepos(this.repoDir, defaultBranch, children);
    // A turn can start during the awaits above. No await may separate this check from the claim that stops a later one.
    const startedMeanwhile = this.waitForRefreshTurn(target.ref);
    if (startedMeanwhile) {
      this.lastVerifyAttemptAt.delete(target.ref);
      return startedMeanwhile;
    }
    this.phaseInFlight.set(target.ref, { phase: 'verifying', since: this.now() });
    await this.markIntegratingFn?.(target.ref);
    this.lastVerification.set(target.ref, 'pending');
    const resume = this.resumes.get(target.ref);
    this.resumes.delete(target.ref);
    let outcome: EpicWorkflowOutcome;
    try {
      outcome = await this.operations.run({
        repoDir: this.repoDir,
        epicRef: target.ref,
        ...withEpicTitle(target.title),
        type: 'verify',
        attributes: { 'git.verified_head_oid': verifiedHeadOid, 'git.base_branch': defaultBranch, 'git.branch': branch },
        work: () => withTimeout(
          this.runWorkflow({
            repoDir: this.repoDir,
            epicRef: target.ref,
            title: target.title,
            body: target.body,
            url: target.url,
            defaultBranch,
            integrationBranch: branch,
            verifiedHeadOid,
            spannedRepos,
            guidance: resume?.guidance,
            continuation: resume?.continuation,
            onPhase: (phase) => this.phaseInFlight.set(target.ref, { phase, since: this.now() }),
          }),
          this.operationTimeoutMs,
          'Epic workflow',
        ),
      });
    } catch (err) {
      this.lastVerification.set(target.ref, 'fail');
      return this.escalate(target, `Epic workflow could not run: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (outcome.kind === 'escalated') {
      this.lastVerification.set(target.ref, 'fail');
      return this.escalate(target, outcome.reason);
    }

    this.lastVerification.set(target.ref, 'pass');
    const oid = outcome.mergeOid ?? verifiedHeadOid;
    const recorded = await this.recordIntegrationQuietly(target, outcome.mergeOid);

    this.clearMergeGuards(target.ref);
    if (recorded) {
      this.onIntegrated?.({ epicRef: target.ref });
      await this.retireQuietly(target.ref, target.title, 'after integrate');
    }
    this.operations.complete({ repoDir: this.repoDir, epicRef: target.ref });
    return { status: 'integrated', oid };
  }

  private stopBeforeVerify(target: EpicIntegrateTarget, integrationExists: boolean): EpicIntegrateOutcome | null {
    const gate = decideEpicIntegrate({ integrationExists, members: target.members, verification: null, inPlace: false });
    switch (gate.action) {
      case 'verify':
        return this.waitForRefreshTurn(target.ref);
      case 'wait':
        return { status: 'waiting', reason: gate.reason };
      case 'blocked':
        this.operations.fail({ repoDir: this.repoDir, epicRef: target.ref, reason: gate.reason });
        return { status: 'blocked', reason: gate.reason };
      case 'noop':
        this.operations.complete({ repoDir: this.repoDir, epicRef: target.ref });
        return { status: 'noop', reason: gate.reason };
      default:
        return { status: 'noop', reason: gate.reason };
    }
  }

  private waitForRefreshTurn(epicRef: TrackerRef): EpicIntegrateOutcome | null {
    const reason = this.resolvingRefresh?.(epicRef) ?? null;
    return reason === null ? null : { status: 'waiting', reason };
  }

  private backingOff(epicRef: TrackerRef): boolean {
    const at = this.now();
    const last = this.lastVerifyAttemptAt.get(epicRef);
    if (last !== undefined && at - last < this.verifyBackoffMs) return true;
    this.lastVerifyAttemptAt.set(epicRef, at);
    return false;
  }

  private async syncOrBlock(epicRef: TrackerRef, branch: string): Promise<EpicIntegrateOutcome | null> {
    try {
      await this.syncPublished?.(epicRef);
      return null;
    } catch (err) {
      const reason = `could not sync ${branch} with its remote copy; deferring the integrate: ${errorMessage(err)}`;
      logger.warn(`epic ${epicRef}: ${reason}`);
      this.operations.fail({ repoDir: this.repoDir, epicRef, reason });
      return { status: 'blocked', reason };
    }
  }

  /** Whether `epicRef` currently has a integrate attempt in flight. */
  isInFlight(epicRef: TrackerRef): boolean {
    return this.inFlight.has(epicRef);
  }

  /** The current phase of an in-flight attempt and how long it has run, so a
   * stuck integrate is legible ("verifying" for 18m) instead of an opaque badge.
   * `null` when nothing is in flight or no long operation has begun this attempt. */
  activePhase(epicRef: TrackerRef): { phase: 'verifying' | 'merging'; sinceMs: number } | null {
    if (!this.inFlight.has(epicRef)) return null;
    const entry = this.phaseInFlight.get(epicRef);
    return entry ? { phase: entry.phase, sinceMs: this.now() - entry.since } : null;
  }

  /** The last retained whole-Epic Verification status for `epicRef`. */
  verificationStatus(epicRef: TrackerRef): EpicVerificationStatus {
    return this.lastVerification.get(epicRef) ?? null;
  }

  /** Record that `epicRef`'s integration branch has fallen behind develop and a
   * refresh could not fast-forward it. A moving base is normal, never a failure:
   * logged quietly and retried on the next trigger, never raised as an operator hold. */
  recordRefreshBehind(epicRef: TrackerRef, reason: string): void {
    logger.debug(`epic ${epicRef} integration refresh behind develop (retrying): ${reason}`);
  }

  /** The hold reason if `epicRef` is currently held by the sticky-escalation guard, else `null`. */
  heldReason(epicRef: TrackerRef): string | null {
    return this.settledEscalated.has(epicRef) ? STICKY_ESCALATION_HOLD_REASON : null;
  }

  /** Reopen an operator-held Epic and carry its feedback into the next resolver turn. */
  resume(epicRef: TrackerRef, guidance: string, continuation: 'continue' | 'fresh'): void {
    this.settledEscalated.delete(epicRef);
    this.lastVerifyAttemptAt.delete(epicRef);
    this.resumes.set(epicRef, { guidance, continuation });
  }

  /** The integration branch's existence and tip OID for `epicRef`; `tip:null` when the branch is absent. */
  async integrationFacts(epicRef: TrackerRef): Promise<{ exists: boolean; tip: string | null }> {
    const branch = integrationBranchName(epicRef);
    const exists = await this.git.branchExists(this.repoDir, branch);
    if (!exists) return { exists: false, tip: null };
    try {
      return { exists: true, tip: await this.git.revParse(this.repoDir, branch) };
    } catch (error) {
      const retiredMeanwhile = !(await this.git.branchExists(this.repoDir, branch));
      if (retiredMeanwhile) return { exists: false, tip: null };
      throw error;
    }
  }

  private escalate(target: EpicIntegrateTarget, reason: string): EpicIntegrateOutcome {
    this.settledEscalated.set(target.ref, this.signatureOf(target.members));
    this.escalateFn(target.ref, reason);
    this.operations.fail({ repoDir: this.repoDir, epicRef: target.ref, reason });
    return { status: 'escalated', reason };
  }

  private signatureOf(members: MemberMergeState[]): string {
    return [...members].sort().join(',');
  }

  private forget(ref: TrackerRef): void {
    this.settledEscalated.delete(ref);
    this.lastVerification.delete(ref);
    this.lastVerifyAttemptAt.delete(ref);
    this.resumes.delete(ref);
  }

  private clearMergeGuards(ref: TrackerRef): void {
    this.settledEscalated.delete(ref);
    this.lastVerifyAttemptAt.delete(ref);
    this.resumes.delete(ref);
  }

  private async completeInPlace(target: EpicIntegrateTarget): Promise<EpicIntegrateOutcome> {
    if ((await this.epicStateFn?.(target.ref)) === 'integrated') {
      this.operations.complete({ repoDir: this.repoDir, epicRef: target.ref });
      return { status: 'noop', reason: 'Epic already completed in place' };
    }
    const defaultBranch = await this.git.symbolicBranch(this.repoDir);
    if (defaultBranch === null) {
      return { status: 'waiting', reason: 'default branch is detached; deferring the in-place completion' };
    }
    const tip = await this.git.revParse(this.repoDir, defaultBranch);
    const recorded = await this.recordIntegrationQuietly(target, null);
    if (recorded) {
      this.onCompletedInPlace?.({ epicRef: target.ref, baseBranch: defaultBranch, ...(target.leftBranch !== undefined ? { leftBranch: target.leftBranch } : {}) });
      this.onIntegrated?.({ epicRef: target.ref });
    }
    this.operations.complete({ repoDir: this.repoDir, epicRef: target.ref });
    return { status: 'integrated', oid: tip };
  }

  private async unmergedRepos(defaultBranch: string, children: readonly EpicRepo[], branch: string): Promise<EpicRepo[]> {
    const unmerged: EpicRepo[] = (await this.git.isAncestor(this.repoDir, defaultBranch, branch)) ? [] : [{ path: HOME_REPO_PATH, dir: this.repoDir, baseBranch: defaultBranch }];
    await forEachYielding(children, async (repo) => {
      if (await hasUnmergedEpicWork(repo, branch)) unmerged.push(repo);
    });
    return unmerged;
  }

  private async addNothing(repos: readonly EpicRepo[], branch: string): Promise<boolean> {
    for (const { dir, baseBranch } of repos) {
      if (baseBranch === null || !(await this.git.isContentContained(dir, baseBranch, branch))) return false;
    }
    return true;
  }

  private async retireContained(target: EpicIntegrateTarget, branch: string): Promise<EpicIntegrateOutcome> {
    const tip = await this.git.revParse(this.repoDir, branch);
    this.settledEscalated.delete(target.ref);
    const recorded = await this.recordIntegrationQuietly(target, null);
    if (recorded) {
      this.onIntegrated?.({ epicRef: target.ref });
      await this.retireQuietly(target.ref, target.title, 'already-contained');
    }
    this.operations.complete({ repoDir: this.repoDir, epicRef: target.ref });
    return { status: 'integrated', oid: tip };
  }

  private async recordIntegrationQuietly(target: EpicIntegrateTarget, mergeCommit: string | null): Promise<boolean> {
    try {
      await this.recordIntegrationFn?.({ epicRef: target.ref, mergeCommit, memberRefs: target.memberRefs ?? [] });
      return true;
    } catch (err) {
      this.onError(`epic ${target.ref} integration snapshot record failed (deferring branch retire): ${String(err)}`);
      return false;
    }
  }

  private async retireQuietly(ref: TrackerRef, title: string | undefined, context: string): Promise<void> {
    try {
      await this.operations.run({
        repoDir: this.repoDir,
        epicRef: ref,
        ...withEpicTitle(title),
        type: 'retire',
        work: () => this.retire(ref),
      });
    } catch (err) {
      this.onError(`epic ${ref} integration branch retire (${context}) failed: ${String(err)}`);
    }
  }
}

export interface EpicRefreshTarget {
  ref: TrackerRef;
  workspaceId?: number | undefined;
  repoDir: string;
  childPath?: string;
  defaultBranch: string;
}

/** A refresh target as dispatched to the corrective resolver, which archives its prompt under the owning Workspace. */
export interface EpicRefreshResolveTarget extends EpicRefreshTarget {
  workspaceId: number;
}

export type EpicRefreshOutcome =
  | { status: 'refreshed'; oid: string }
  | { status: 'resolving'; detail: string }
  | { status: 'deferred'; reason: string }
  | { status: 'backing-off'; reason: string }
  | { status: 'escalated'; reason: string };

export type EpicRefreshResolveDispatchOutcome =
  | { status: 'dispatched' }
  | { status: 'escalated'; reason: string };

export const REFRESH_ESCALATION_BACKOFF_MS = 5 * 60_000;

type EpicRefreshState =
  | { phase: 'resolving'; baseOid: string; target: EpicRefreshTarget }
  | { phase: 'settling-turn'; target: EpicRefreshTarget }
  | { phase: 'turn-completed' }
  | { phase: 'backing-off'; baseOid: string; until: number };

const refreshKey = ({ ref, repoDir }: Pick<EpicRefreshTarget, 'ref' | 'repoDir'>): string => `${repoDir}\0${ref}`;

/** Refreshes a live integration branch after the default branch advances. */
export class EpicRefresh {
  private readonly states = new Map<string, EpicRefreshState>();

  constructor(private readonly deps: {
    git?: Pick<EpicGit, 'revParse'>;
    merge?: (args: MergeIntoBaseArgs) => Promise<MergeIntoBaseOutcome>;
    dispatchResolve: (target: EpicRefreshTarget, detail: string) => Promise<EpicRefreshResolveDispatchOutcome>;
    escalate: (epicRef: TrackerRef, reason: string) => void;
    now?: () => number;
    backoffMs?: number;
    /** Whether the Epic's workflow is running, and so owns the checkout of its branch. */
    isIntegrating?: (epicRef: TrackerRef) => boolean;
    /** A corrective turn started or ended. */
    onResolvingChanged?: (epicRef: TrackerRef) => void;
  }) {}

  /** What the Epic's in-flight corrective turn is doing, in whichever repo it runs; `null` when none is in flight. */
  resolving(epicRef: TrackerRef): string | null {
    for (const state of this.states.values()) {
      if ((state.phase !== 'resolving' && state.phase !== 'settling-turn') || state.target.ref !== epicRef) continue;
      const { defaultBranch, childPath } = state.target;
      const where = childPath === undefined ? '' : ` in Child Repo ${childPath}`;
      return `Conflict resolution in progress: an agent is merging ${defaultBranch} into ${integrationBranchName(epicRef)}${where}. Integration waits until it finishes.`;
    }
    return null;
  }

  refresh(target: EpicRefreshTarget): Promise<EpicRefreshOutcome> {
    return this.attempt(target);
  }

  /** The corrective turn for `target` has finished: re-run the refresh, which may now decide it still conflicts. */
  async completeTurn(target: EpicRefreshTarget): Promise<EpicRefreshOutcome> {
    this.states.set(refreshKey(target), { phase: 'settling-turn', target });
    const outcome = await this.attempt(target);
    this.deps.onResolvingChanged?.(target.ref);
    return outcome;
  }

  /** Escalate on behalf of a corrective turn that could not complete, releasing its in-flight claim. */
  escalateTurn(target: Pick<EpicRefreshTarget, 'ref' | 'repoDir'>, reason: string): void {
    const state = this.states.get(refreshKey(target));
    this.states.delete(refreshKey(target));
    this.escalateWithBackoff(target, state?.phase === 'resolving' ? state.baseOid : undefined, reason);
    this.deps.onResolvingChanged?.(target.ref);
  }

  private armBackoff(target: Pick<EpicRefreshTarget, 'ref' | 'repoDir'>, baseOid: string): void {
    this.states.set(refreshKey(target), {
      phase: 'backing-off',
      baseOid,
      until: (this.deps.now ?? Date.now)() + (this.deps.backoffMs ?? REFRESH_ESCALATION_BACKOFF_MS),
    });
  }

  private escalateWithBackoff(target: Pick<EpicRefreshTarget, 'ref' | 'repoDir'>, baseOid: string | undefined, reason: string): void {
    if (baseOid !== undefined) this.armBackoff(target, baseOid);
    else this.states.delete(refreshKey(target));
    this.deps.escalate(target.ref, reason);
  }

  private attempt(target: EpicRefreshTarget): Promise<EpicRefreshOutcome> {
    const branch = integrationBranchName(target.ref);
    const key = refreshKey(target);
    return withBaseCheckoutLock(target.repoDir, async () => {
      if (this.states.get(key)?.phase === 'resolving') return { status: 'resolving', detail: 'corrective turn in flight' };
      const expectedOid = await (this.deps.git ?? Git).revParse(target.repoDir, target.defaultBranch);
      const held = this.states.get(key);
      if (held?.phase === 'backing-off' && held.baseOid === expectedOid && (this.deps.now ?? Date.now)() < held.until) {
        return { status: 'backing-off', reason: 'after an escalated refresh against this base' };
      }
      const outcome = await withRepoLock(target.repoDir, () =>
        (this.deps.merge ?? mergeIntoBase)({
          repoDir: target.repoDir,
          baseBranch: branch,
          branch: target.defaultBranch,
          expectedOid,
          mode: 'merge',
          mutexHeld: true,
        }),
      );
      return this.settleMerge(target, expectedOid, outcome);
    });
  }

  private async settleMerge(target: EpicRefreshTarget, expectedOid: string, outcome: MergeIntoBaseOutcome): Promise<EpicRefreshOutcome> {
    const key = refreshKey(target);
    if (outcome.ok) {
      this.states.delete(key);
      return { status: 'refreshed', oid: outcome.oid };
    }
    const phase = this.states.get(key)?.phase;
    const turnDone = phase === 'settling-turn' || phase === 'turn-completed';
    if (outcome.reason === 'fallback-pr-manual' || outcome.reason === 'target-advanced') {
      if (turnDone) this.states.set(key, { phase: 'turn-completed' });
      return { status: 'deferred', reason: outcome.detail };
    }
    if (outcome.reason !== 'conflict') {
      const reason = `integration refresh failed: ${outcome.detail}`;
      this.escalateWithBackoff(target, expectedOid, reason);
      return { status: 'escalated', reason };
    }
    if (turnDone) {
      const reason = `integration refresh still conflicts after corrective turn: ${outcome.detail}`;
      this.escalateWithBackoff(target, expectedOid, reason);
      return { status: 'escalated', reason };
    }
    if (this.deps.isIntegrating?.(target.ref)) return { status: 'deferred', reason: 'the Epic is integrating, which has its branch checked out' };
    this.states.set(key, { phase: 'resolving', baseOid: expectedOid, target });
    let dispatch: EpicRefreshResolveDispatchOutcome;
    try {
      dispatch = await this.deps.dispatchResolve(target, outcome.detail);
    } catch (err) {
      this.states.delete(key);
      throw err;
    }
    if (dispatch.status === 'escalated') {
      this.armBackoff(target, expectedOid);
      return dispatch;
    }
    this.deps.onResolvingChanged?.(target.ref);
    return { status: 'resolving', detail: outcome.detail };
  }
}

const PRE_SPAWN: ReadonlySet<string> = new Set(['draft', 'ready']);

export interface EpicIntegrateTrigger {
  submit(target: EpicIntegrateTarget): Promise<unknown>;
}

export interface EpicRefreshTrigger {
  refresh(target: EpicRefreshTarget): Promise<EpicRefreshOutcome>;
}

export interface RetiredEpicBranch {
  epicRef: TrackerRef;
  branch: string;
  baseBranch: string;
  repo?: string;
}

/** Coordinates integration-branch creation, task bases, and poll-time triggers. */
export class EpicLifecycle {
  private readyMemberRefs = new Set<TrackerRef>();
  private leafEpicRefs = new Set<TrackerRef>();
  private latestTickets: Ticket[] = [];
  private operations = new EpicOperations();
  private onIntegrationBranchRetired: ((event: RetiredEpicBranch) => Promise<void>) | undefined;
  private onIntegrationBranchEvent: ((event: EpicBranchStep) => Promise<void> | void) | undefined;
  private workspaceId: number | undefined;
  private staleByEpic = new Map<TrackerRef, Promise<boolean>>();

  constructor(
    private readonly tasks: TaskService,
    private readonly workingDir: string,
    private readonly fireAndForget: FireAndForget,
    private readonly git: Pick<EpicGit, 'symbolicBranch' | 'branchExists' | 'revParse' | 'createBranch' | 'deleteBranch' | 'branchCheckedOutAt' | 'isAncestor' | 'taskMergeCommit'> = Git,
    private readonly onError: (msg: string) => void = logger.error,
    private epicIntegrate?: EpicIntegrateTrigger,
    private epicRefresh?: EpicRefreshTrigger,
  ) {}

  attachWorkspace(workspaceId: number): void {
    this.workspaceId = workspaceId;
  }

  attachIntegrateTrigger(trigger: EpicIntegrateTrigger): void {
    this.epicIntegrate = trigger;
  }

  attachRefreshTrigger(trigger: EpicRefreshTrigger): void {
    this.epicRefresh = trigger;
  }

  attachOperations(operations: EpicOperations): void {
    this.operations = operations;
  }

  attachIntegrationBranchRetired(listener: (event: RetiredEpicBranch) => Promise<void>): void {
    this.onIntegrationBranchRetired = listener;
  }

  attachIntegrationBranchEvent(listener: (event: EpicBranchStep) => Promise<void> | void): void {
    this.onIntegrationBranchEvent = listener;
  }

  async refreshAfterDefaultBranchAdvance(defaultBranch: string): Promise<void> {
    this.staleByEpic.clear();
    if (!this.epicRefresh) return;
    const tickets = this.latestTickets.length > 0
      ? this.latestTickets
      : await persistedTickets(await this.tasks.list(), await this.tasks.listTrackerContainers());
    await this.refreshDriftedEpics(defaultBranch, deriveLeafEpics(tickets));
  }

  /** Whether every member of `epicRef` is a mirrored Task with resolved
   * `isolationMode === 'direct'` — the sole decider of an Epic's in-place
   * status. `members`, when given, skips the (open-leaf-only) re-derivation
   * `membersOf` would otherwise do, so a closed Epic's members are still seen.
   * `rows` should already be scoped to this Workspace: a tracker ref is only
   * unique within a repo, so an unscoped `rows` list could borrow another
   * Workspace's same-numbered issue. */
  isInPlace(epicRef: TrackerRef, rows: readonly TaskRow[], members: readonly TrackerRef[] = this.membersOf(epicRef)): boolean {
    if (members.length === 0) return false;
    const byRef = new Map<TrackerRef, TaskRow>();
    for (const row of rows) if (row.trackerRef != null) byRef.set(row.trackerRef, row);
    return members.every((ref) => byRef.get(ref)?.isolationMode === 'direct');
  }

  private async refreshDriftedEpics(defaultBranch: string, epics: readonly { ref: TrackerRef }[]): Promise<void> {
    if (!this.epicRefresh || epics.length === 0) return;
    const rows = await this.tasks.list(this.workspaceId == null ? undefined : { workspaceId: this.workspaceId });
    let childPaths: string[] | undefined;
    for (const epic of epics) {
      if (this.isInPlace(epic.ref, rows)) continue;
      if (!(await this.git.branchExists(this.workingDir, integrationBranchName(epic.ref)))) continue;
      const membersCompleted = this.membersCompleted(epic.ref, rows);
      await this.refreshIfBehind({ ref: epic.ref, workspaceId: this.workspaceId ?? undefined, repoDir: this.workingDir, defaultBranch }, membersCompleted);
      childPaths ??= await childRepoPaths(this.workingDir);
      await forEachYielding(await epicChildRepos(this.workingDir, epic.ref, childPaths), async ({ path, dir, baseBranch }) => {
        if (baseBranch !== null) await this.refreshIfBehind({ ref: epic.ref, workspaceId: this.workspaceId ?? undefined, repoDir: dir, childPath: path, defaultBranch: baseBranch }, membersCompleted);
      });
    }
  }

  private membersCompleted(epicRef: TrackerRef, rows: readonly TaskRow[]): boolean {
    const byRef = new Map(rows.map((row) => [row.trackerRef, row]));
    return this.membersOf(epicRef).every((ref) => reduceMemberState(byRef.get(ref)) === 'completed');
  }

  private async refreshIfBehind(target: EpicRefreshTarget, membersCompleted: boolean): Promise<void> {
    const { ref, repoDir, childPath, defaultBranch } = target;
    const branch = integrationBranchName(ref);
    if (await this.git.isAncestor(repoDir, branch, defaultBranch)) return;
    const where = childPath === undefined ? '' : ` in Child Repo ${childPath}`;
    try {
      // After an interrupted publish, moving the branch would hide the merge commit that integration has yet to record.
      if (membersCompleted && (await this.git.taskMergeCommit(repoDir, defaultBranch, branch)) !== null) return;
      const outcome = await this.epicRefresh!.refresh(target);
      if (outcome.status !== 'refreshed') {
        const why = 'reason' in outcome ? outcome.reason : outcome.detail;
        const log = outcome.status === 'resolving' || outcome.status === 'backing-off' ? logger.debug : logger.warn;
        log(`epic ${ref} still behind ${defaultBranch}${where} after refresh: ${outcome.status} (${why})`);
      }
    } catch (err) {
      this.onError(`epic ${ref} integration refresh${where} failed: ${String(err)}`);
    } finally {
      this.staleByEpic.delete(ref);
    }
  }

  async reconcile(tickets: Ticket[], mirrored: TaskRow[]): Promise<void> {
    const { epics, readinessByRef, byRef } = await this.deriveReadyEpics(tickets, mirrored);

    let cachedDefault: string | null | undefined;
    const defaultBranchOnce = async (): Promise<string | null> => {
      if (cachedDefault === undefined) cachedDefault = await this.git.symbolicBranch(this.workingDir);
      return cachedDefault;
    };
    if (this.epicRefresh) {
      const defaultBranch = await defaultBranchOnce();
      if (defaultBranch !== null) await this.refreshDriftedEpics(defaultBranch, epics);
    }
    if (this.readyMemberRefs.size === 0 && this.epicIntegrate === undefined) return;

    const defaultBranch = await defaultBranchOnce();
    if (defaultBranch === null) return;

    for (const epic of epics) {
      const inPlace = this.isInPlace(epic.ref, mirrored, epic.members);
      if (!inPlace) await this.syncMemberBases(epic, byRef, defaultBranch);
      await this.submitWholeEpicIntegrate(epic, byRef, inPlace);
    }
    await this.integrateClosedEpics(tickets, readinessByRef, mirrored, byRef);
  }

  private async deriveReadyEpics(tickets: Ticket[], mirrored: TaskRow[]): Promise<{
    epics: DerivedEpic[];
    readinessByRef: Map<TrackerRef, { agentWorkable: boolean }>;
    byRef: Map<TrackerRef, TaskRow>;
  }> {
    this.staleByEpic.clear();
    this.latestTickets = tickets;
    const mirroredWithDeps = mirrored.length > 0 ? await this.tasks.listWithDeps({ workspaceId: mirrored[0]!.workspaceId ?? undefined }) : [];
    const readinessByRef = new Map<TrackerRef, { agentWorkable: boolean }>();
    for (const task of mirroredWithDeps) {
      if (task.origin === 'mirrored' && task.trackerRef !== null) readinessByRef.set(task.trackerRef, { agentWorkable: task.agentWorkable });
    }
    const epics = deriveLeafEpics(tickets, readinessByRef);
    this.leafEpicRefs = new Set(epics.map((epic) => epic.ref));
    const byRef = new Map<TrackerRef, TaskRow>();
    for (const task of mirrored) if (task.trackerRef != null) byRef.set(task.trackerRef, task);
    const isHumanOnlyDueNow = (t: (typeof mirroredWithDeps)[number]) => t.humanOnly && t.openBlockerCount === 0 && t.state === 'ready' && t.trackerRef !== null;
    const humanOnlyDueNowRefs = new Set(mirroredWithDeps.filter(isHumanOnlyDueNow).map((t) => t.trackerRef));
    for (const epic of epics) epic.ready = epic.members.filter((ref) => epic.ready.includes(ref) || humanOnlyDueNowRefs.has(ref));
    const readyRefs = new Set<TrackerRef>();
    for (const epic of epics) for (const ref of epic.ready) readyRefs.add(ref);
    this.readyMemberRefs = readyRefs;
    return { epics, readinessByRef, byRef };
  }

  private async syncMemberBases(epic: DerivedEpic, byRef: ReadonlyMap<TrackerRef, TaskRow>, defaultBranch: string): Promise<void> {
    const branch = integrationBranchName(epic.ref);
    const unfinishedReadyWorktreeRefs = epic.ready.filter((ref) => byRef.get(ref)?.isolationMode === 'worktree' && reduceMemberState(byRef.get(ref)) !== 'completed');
    if (unfinishedReadyWorktreeRefs.length > 0) await this.cutAndAssignBranch(epic, unfinishedReadyWorktreeRefs, byRef, defaultBranch);
    else if (epic.members.some((ref) => reduceMemberState(byRef.get(ref)) !== 'completed')) await this.cutLateChildBranches(epic.ref, branch);
    for (const memberRef of epic.members) {
      const task = byRef.get(memberRef);
      if (!task || task.isolationMode !== 'direct') continue;
      const live = await this.tasks.get(task.id);
      if (PRE_SPAWN.has(live.state) && live.baseBranch === branch) await this.tasks.setBaseBranch(live.id, null);
    }
  }

  private async cutAndAssignBranch(epic: DerivedEpic, memberRefs: readonly TrackerRef[], byRef: ReadonlyMap<TrackerRef, TaskRow>, defaultBranch: string): Promise<void> {
    const branch = integrationBranchName(epic.ref);
    try {
      await this.operations.run({
        repoDir: this.workingDir,
        epicRef: epic.ref,
        epicTitle: epic.title,
        type: 'cut',
        attributes: { 'epic.integration_branch': branch },
        work: async () => {
          await this.ensureIntegrationBranch(branch, defaultBranch);
          await this.ensureChildBranches(branch);
        },
      });
      for (const memberRef of memberRefs) {
        const task = byRef.get(memberRef);
        if (!task) continue;
        const live = await this.tasks.get(task.id);
        if (PRE_SPAWN.has(live.state) && live.baseBranch !== branch) await this.tasks.setBaseBranch(live.id, branch);
      }
    } catch (err) {
      const reason = `integration branch reconcile failed: ${String(err)}`;
      this.operations.fail({ repoDir: this.workingDir, epicRef: epic.ref, reason });
      this.onError(`epic ${epic.ref} ${reason}`);
    }
  }

  private async integrateClosedEpics(
    tickets: Ticket[],
    readinessByRef: ReadonlyMap<TrackerRef, { agentWorkable: boolean }>,
    mirrored: TaskRow[],
    byRef: ReadonlyMap<TrackerRef, TaskRow>,
  ): Promise<void> {
    if (!this.epicIntegrate) return;
    const closed = deriveLeafEpics(tickets, readinessByRef, { includeClosed: true }).filter(
      (epic) => !this.leafEpicRefs.has(epic.ref),
    );
    for (const epic of closed) {
      const inPlace = this.isInPlace(epic.ref, mirrored, epic.members);
      if (!inPlace && !(await this.git.branchExists(this.workingDir, integrationBranchName(epic.ref)))) continue;
      await this.submitWholeEpicIntegrate(epic, byRef, inPlace);
    }
  }

  private async submitWholeEpicIntegrate(epic: DerivedEpic, byRef: ReadonlyMap<TrackerRef, TaskRow>, inPlace: boolean): Promise<void> {
    const trigger = this.epicIntegrate;
    if (!trigger) return;
    const members = await Promise.all(
      epic.members.map(async (ref) => {
        const task = byRef.get(ref);
        return reduceMemberState(task ? await this.tasks.get(task.id) : undefined);
      }),
    );
    const branch = integrationBranchName(epic.ref);
    const leftBranch = inPlace && (await this.git.branchExists(this.workingDir, branch)) ? branch : undefined;
    this.fireAndForget(() => trigger
      .submit({
        ref: epic.ref,
        title: epic.title,
        ...(epic.body !== undefined ? { body: epic.body } : {}),
        ...(epic.url !== undefined ? { url: epic.url } : {}),
        members,
        memberRefs: epic.members,
        inPlace,
        ...(leftBranch !== undefined ? { leftBranch } : {}),
      })
      .catch((err) => this.onError(`epic ${epic.ref} whole-Epic integrate attempt failed: ${String(err)}`)), { op: 'epic.integrateTrigger', level: 'error', context: { epicRef: epic.ref } });
  }

  membersOf(epicRef: TrackerRef): TrackerRef[] {
    return deriveLeafEpics(this.latestTickets).find((epic) => epic.ref === epicRef)?.members ?? [];
  }

  awaitsBase(task: TaskRow): boolean {
    if (task.isolationMode === 'direct') return false;
    return task.origin === 'mirrored' && task.baseBranch == null && task.trackerRef != null && this.readyMemberRefs.has(task.trackerRef);
  }

  async memberBaseNotReady(task: TaskRow): Promise<EpicBaseGate> {
    if (task.isolationMode === 'direct') return 'ready';
    if (task.origin !== 'mirrored') return 'ready';
    if (this.awaitsBase(task)) return 'missing';
    const epicRef = task.mapRef ?? parseIntegrationBranch(task.baseBranch);
    if (epicRef === null) return 'ready';
    const branch = integrationBranchName(epicRef);
    try {
      const exists = await this.git.branchExists(this.workingDir, branch);
      if (task.baseBranch === branch) return exists ? await this.integrationBranchStale(task, epicRef, branch) : 'missing';
      if (exists) return 'missing';
      return (await this.isLeafEpic(epicRef, task.workspaceId)) ? 'missing' : 'ready';
    } catch (err) {
      this.onError(`epic ${epicRef} integration branch existence check failed: ${String(err)}`);
      return 'missing';
    }
  }

  private async integrationBranchStale(task: TaskRow, epicRef: TrackerRef, branch: string): Promise<EpicBaseGate> {
    if (task.workspaceId === null) return 'ready';
    const workspaceId = task.workspaceId;
    let stale = this.staleByEpic.get(epicRef);
    if (stale === undefined) {
      stale = this.computeStale(workspaceId, epicRef, branch);
      this.staleByEpic.set(epicRef, stale);
      stale.catch(() => this.staleByEpic.delete(epicRef));
    }
    return (await stale) ? 'stale' : 'ready';
  }

  private async computeStale(workspaceId: number, epicRef: TrackerRef, branch: string): Promise<boolean> {
    if (!(await this.tasks.epicHasEpicBlockers(workspaceId, epicRef))) return false;
    const base = await this.git.symbolicBranch(this.workingDir);
    if (base === null) return false;
    if (!(await this.git.isAncestor(this.workingDir, branch, base))) return true;
    for (const { dir, baseBranch } of await epicChildRepos(this.workingDir, epicRef)) {
      if (baseBranch !== null && !(await this.git.isAncestor(dir, branch, baseBranch))) return true;
    }
    return false;
  }

  private async isLeafEpic(epicRef: TrackerRef, workspaceId: number | null): Promise<boolean> {
    if (this.leafEpicRefs.has(epicRef)) return true;
    const listArg = workspaceId == null ? undefined : { workspaceId };
    const tickets = await persistedTickets(
      await this.tasks.list(listArg),
      await this.tasks.listTrackerContainers(workspaceId ?? undefined),
    );
    this.leafEpicRefs = new Set(deriveLeafEpics(tickets).map((epic) => epic.ref));
    return this.leafEpicRefs.has(epicRef);
  }

  /** Covers a Child Repo switched on mid-Epic when no ready Member would cut its branch. */
  private async cutLateChildBranches(epicRef: TrackerRef, branch: string): Promise<void> {
    try {
      // The Home Repo's lock keeps this from bringing back a branch that is being retired.
      await withRepoLock(this.workingDir, async () => {
        if (await this.git.branchExists(this.workingDir, branch)) await this.ensureChildBranches(branch);
      });
    } catch (err) {
      this.onError(`epic ${epicRef} could not cut ${branch} in every Child Repo: ${String(err)}`);
    }
  }

  private async ensureChildBranches(branch: string): Promise<void> {
    const paths = await this.tasks.workContexts.childRepoPaths({ workspaceId: this.workspaceId ?? null, workingDir: this.workingDir });
    await forEachYielding(paths, (path) => ensureChildEpicBranch(this.workingDir, path, branch, (step) => this.onIntegrationBranchEvent?.(step)));
  }

  private ensureIntegrationBranch(branch: string, defaultBranch: string): Promise<void> {
    return withRepoLock(this.workingDir, async () => {
      if (await this.git.branchExists(this.workingDir, branch)) return;
      try {
        await this.git.createBranch(this.workingDir, branch, defaultBranch);
        const oid = await this.git.revParse(this.workingDir, branch);
        await this.onIntegrationBranchEvent?.({ step: 'branch-created', branch, fromBranch: defaultBranch, oid });
      } catch (err) {
        await this.onIntegrationBranchEvent?.({ step: 'branch-create-failed', branch, fromBranch: defaultBranch, error: errorMessage(err) });
        throw err;
      }
    });
  }

  /** The Home Repo's branch goes last, so an interrupted retirement is picked up again. */
  async retireIntegrationBranch(epicRef: TrackerRef): Promise<boolean> {
    return withRepoLock(this.workingDir, async () => {
      await retireChildEpicBranches(
        this.workingDir,
        epicRef,
        (repo) => this.unpublish(repo, integrationBranchName(epicRef)),
        async ({ path, baseBranch }) => {
          await this.onIntegrationBranchRetired?.({ epicRef, branch: integrationBranchName(epicRef), baseBranch: baseBranch ?? 'HEAD', repo: path });
        },
        ({ path }, error) => this.onError(`epic ${epicRef} integration branch retire failed in Child Repo ${path}: ${errorMessage(error)}`),
      );
      return this.retireHomeBranch(epicRef);
    });
  }

  private unpublish(repo: { path: string; dir: string }, branch: string): Promise<void> {
    return unpublishEpicBranch(repo, branch, (step) => this.onIntegrationBranchEvent?.(step));
  }

  private async retireHomeBranch(epicRef: TrackerRef): Promise<boolean> {
    const branch = integrationBranchName(epicRef);
    const defaultBranch = await this.git.symbolicBranch(this.workingDir);
    if (defaultBranch === null || !(await this.git.branchExists(this.workingDir, branch))) return false;
    if ((await this.git.branchCheckedOutAt(this.workingDir, branch)) !== null) return false;
    if (!(await this.git.isAncestor(this.workingDir, defaultBranch, branch))) return false;
    const baseTipOid = await this.git.revParse(this.workingDir, defaultBranch);
    let retired = false;
    await withEphemeralMergeWorktree(
      {
        repoDir: this.workingDir,
        baseTipOid,
        onRemoveError: ({ error, worktreeDir }) => {
          logger.warn('epic: removing the retirement worktree failed', {
            'epic.ref': epicRef,
            'epic.worktree': worktreeDir,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      },
      async (worktreeDir) => {
        if (!(await this.git.branchExists(worktreeDir, branch))) return;
        if ((await this.git.branchCheckedOutAt(worktreeDir, branch)) !== null) return;
        if (!(await this.git.isAncestor(worktreeDir, defaultBranch, branch))) return;
        await this.unpublish({ path: HOME_REPO_PATH, dir: this.workingDir }, branch);
        await withRepoLock(this.workingDir, () => this.git.deleteBranch(worktreeDir, branch));
        retired = true;
      },
    );
    if (!retired) return false;
    await this.onIntegrationBranchRetired?.({ epicRef, branch, baseBranch: defaultBranch });
    return true;
  }
}
