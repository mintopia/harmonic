import { Git, remoteTrackingRef } from './git.js';
import { withEphemeralMergeWorktree } from './ephemeral-merge-worktree.js';
import { inLockOrder, withBaseCheckoutLock } from './repo-lock.js';
import { captureDirtyPaths, syncBaseCheckout } from './base-checkout-sync.js';
import { startActiveChildOperation, type Operation } from '../telemetry/operations.js';
import { logger } from '../logger.js';
import { errorMessage } from '../error-handling.js';

function within<T>(operation: Operation | undefined, work: () => Promise<T>): Promise<T> {
  return operation ? operation.run(work) : work();
}

const MAX_RECONCILE_REBUILDS = 2;

const UNSUPPORTED_GIT_MAX_REBUILDS = 8;

const MAX_PUSH_ATTEMPTS = 5;

export interface ConflictResolveContext {
  baseDir: string;
  baseBranch: string;
  taskBranch: string;
  unmergedPaths: string[];
  turn: number; // 1-based
}

export interface PostMergeCheckResult {
  pass: boolean;
  output: string; // failing command output to surface on escalation; empty when pass
}

export interface MergePolicyDeps {
  // Drive one bounded agentic resolve turn against the conflicted base checkout.
  // The turn edits files and `git add`s them in ctx.baseDir; the policy re-checks
  // for remaining conflicts and completes the merge commit itself.
  resolveConflictTurn: (ctx: ConflictResolveContext) => Promise<void>;
  // Run the deterministic verify commands once against the merged base tip.
  // Only invoked when input.postMergeCheck is true.
  runPostMergeCheck: (mergeOid: string, baseDir: string) => Promise<PostMergeCheckResult>;
  // Escalate the task with a composed plain-language reason (NEVER a raw git conflict dump).
  escalate: (reason: string) => Promise<void>;
  // Observe each merge step as it happens, for the merge-visibility timeline.
  // Must never throw and must not block: the policy fires it and moves on.
  onStep?: (event: MergeStepEvent) => void;
}

export type MergeBuildDeps = Omit<MergePolicyDeps, 'escalate'>;

/** One observable step of a single merge, in emission order, for the merge-visibility timeline. */
export type MergeStepEvent =
  | { step: 'started'; baseBranch: string; taskBranch: string }
  | { step: 'conflict'; paths: string[] }
  | { step: 'resolve-turn'; turn: number; unmergedCount: number }
  | { step: 'post-check-skipped'; mergeOid: string }
  | { step: 'post-check-passed'; mergeOid: string }
  | { step: 'reverted'; mergeOid: string; revertOid: string }
  | { step: 'merged'; mergeOid: string }
  | { step: 'checkout-synced'; mergeOid: string; mergedPaths: string[]; keptPaths: string[]; error?: string }
  | { step: 'retired'; branch: string; baseBranch: string }
  | { step: 'completed-in-place'; baseBranch: string; leftBranch?: string }
  | { step: 'reconciled'; fromBase: string; toBase: string; mergeOid: string }
  | { step: 'rebuilding'; fromBase: string; toBase: string; paths: string[] }
  // 'target-advanced' is kept here only to read pre-ADR-0040 persisted rows;
  // nothing emits it anymore (see MergePolicyOutcome, which never produces it).
  | { step: 'escalated'; reason: 'conflict' | 'post-merge-red' | 'write-failed' | 'target-advanced'; message: string };

function emitStep(deps: MergeBuildDeps, event: MergeStepEvent): void {
  try {
    deps.onStep?.(event);
  } catch (err) {
    // A visibility sink must never break the merge it observes, but a
    // throwing onStep is a bug in the caller's contract (it "must never
    // throw") worth surfacing.
    logger.warn('merge: onStep visibility sink threw', {
      'merge.step': event.step,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export interface MergePolicyInput {
  baseDir: string; // persistent repository checkout: its repo identity is the mutex key and it owns baseBranch
  baseBranch: string;
  taskBranch: string;
  /** Merge this remote's branches and push the result there; local branches stay put. The caller fetches `taskBranch`. */
  remote?: string;
  conflictResolveTurns: number; // bounded agentic resolve turns; 0 => escalate on first conflict
  postMergeCheck: boolean; // run the post-merge deterministic check in the isolated worktree
  spanAttributes?: Record<string, string | number | boolean>; // extra attributes for the merge span (e.g. run.id)
}

export type MergePolicyOutcome =
  | { kind: 'merged'; mergeOid: string }
  | { kind: 'escalated'; reason: 'conflict' | 'post-merge-red' | 'write-failed'; message: string };

/** No ref or worktree points at `mergeOid`, so dropping this value discards the merge. */
export interface BuiltMerge {
  readonly input: MergePolicyInput;
  readonly mergeOid: string;
  readonly baseTipOid: string;
}

interface MergeBuildFailure {
  kind: 'escalated';
  reason: 'conflict' | 'post-merge-red';
  message: string;
  rawOutput: string;
}

/** Git refused the merge for a reason other than a conflict, e.g. unrelated histories. */
export class MergeRefused extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'MergeRefused';
  }
}

export type MergeBuildOutcome = { kind: 'built'; merge: BuiltMerge } | MergeBuildFailure;

function conflictMessage(taskBranch: string, baseBranch: string, conflictResolveTurns: number): string {
  if (conflictResolveTurns === 0) {
    return `Merging ${taskBranch} into ${baseBranch} hit conflicts and automated resolution is disabled (0 resolve turns); a human needs to resolve them.`;
  }
  const turns = conflictResolveTurns === 1 ? '1 automated resolve turn' : `${conflictResolveTurns} automated resolve turns`;
  return `Merging ${taskBranch} into ${baseBranch} hit conflicts that ${turns} could not settle; a human needs to resolve them.`;
}

function postMergeRedMessage(taskBranch: string, baseBranch: string, output: string): string {
  return `The post-merge check on ${baseBranch} failed after merging ${taskBranch}; the merge was discarded and the base is unchanged.\n\nFailing output:\n${output}`;
}

function reconcileConflictMessage(taskBranch: string, baseBranch: string, rebuilds: number): string {
  return `Merging ${taskBranch} into ${baseBranch} kept conflicting with changes arriving on ${baseBranch} (rebuilt ${rebuilds} times); a human needs to resolve them.`;
}

function unsupportedGitMessage(taskBranch: string, baseBranch: string, rebuilds: number): string {
  return `Merging ${taskBranch} into ${baseBranch} could not be reconciled after ${rebuilds} rebuilds because this git is older than 2.38 and has no \`merge-tree --write-tree\` to reconcile a moved base without rebuilding each time; upgrade git to 2.38 or newer.`;
}

async function escalateConflict(input: MergePolicyInput, rawOutput: string): Promise<MergeBuildFailure> {
  await Git.abortMerge(input.baseDir);
  const message = conflictMessage(input.taskBranch, input.baseBranch, input.conflictResolveTurns);
  return { kind: 'escalated', reason: 'conflict', message, rawOutput };
}

async function resolveConflict(
  input: MergePolicyInput,
  deps: MergeBuildDeps,
): Promise<{ mergeOid: string } | { escalated: true }> {
  for (let turn = 1; turn <= input.conflictResolveTurns; turn++) {
    const unmerged = await Git.unmergedPaths(input.baseDir);
    if (unmerged.length === 0) break;

    const turnOp = startActiveChildOperation('merge.resolve', {
      'merge.turn': turn,
      'merge.unmerged_count': unmerged.length,
    });
    logger.info('merge: resolving conflicts', { 'merge.turn': turn, 'merge.unmerged_count': unmerged.length });
    emitStep(deps, { step: 'resolve-turn', turn, unmergedCount: unmerged.length });
    try {
      await within(turnOp, () =>
        deps.resolveConflictTurn({
          baseDir: input.baseDir,
          baseBranch: input.baseBranch,
          taskBranch: input.taskBranch,
          unmergedPaths: unmerged,
          turn,
        }),
      );
    } finally {
      turnOp?.end();
    }

    const stillUnmerged = await Git.unmergedPaths(input.baseDir);
    const settled: { mergeOid: string } | 'remain' | 'failed' = stillUnmerged.length > 0
      ? 'remain'
      : await Git.completeMerge(input.baseDir).then((done) => (done.ok ? { mergeOid: done.mergeOid } : 'failed'));
    if (settled === 'remain') {
      logger.warn('merge: conflicts remain after resolve turn', {
        'merge.turn': turn,
        'merge.unmerged_count': stillUnmerged.length,
      });
    }
    if (typeof settled === 'object') {
      logger.info('merge: completed after resolution', { 'merge.turn': turn, 'merge.oid': settled.mergeOid });
    }
    if (typeof settled === 'object') return settled;
    if (settled === 'failed') break;
  }
  return { escalated: true };
}

const readBaseTip = ({ baseDir, baseBranch, remote }: MergePolicyInput): Promise<string> =>
  remote === undefined ? Git.revParse(baseDir, baseBranch) : Git.fetchRemoteBranch(baseDir, remote, baseBranch);

async function criticalSection(input: MergePolicyInput, deps: MergeBuildDeps): Promise<{ kind: 'checked'; mergeOid: string } | MergeBuildFailure> {
  const merge = await Git.mergeNoFf(input.baseDir, input.remote === undefined ? input.taskBranch : remoteTrackingRef(input.remote, input.taskBranch));
  if (!merge.ok && !merge.conflict) throw new MergeRefused(merge.detail);
  const started: { mergeOid: string } | { conflict: true; paths: string[]; rawOutput: string } = merge.ok
    ? { mergeOid: merge.mergeOid }
    : { conflict: true, paths: await Git.unmergedPaths(input.baseDir), rawOutput: merge.detail };
  if ('conflict' in started) {
    logger.warn('merge: conflicts detected', { 'merge.task_branch': input.taskBranch, 'merge.unmerged_count': started.paths.length });
  }

  let mergeOid: string;
  if ('mergeOid' in started) {
    mergeOid = started.mergeOid;
  } else {
    emitStep(deps, { step: 'conflict', paths: started.paths });
    const resolved = await resolveConflict(input, deps);
    if ('escalated' in resolved) return escalateConflict(input, started.rawOutput);
    mergeOid = resolved.mergeOid;
  }

  if (input.postMergeCheck) {
    const checkOp = startActiveChildOperation('merge.post-check', { 'merge.oid': mergeOid });
    logger.info('merge: running post-merge check', { 'merge.oid': mergeOid });
    const check = await within(checkOp, () => deps.runPostMergeCheck(mergeOid, input.baseDir));
    checkOp?.update({ 'merge.post_check_pass': check.pass });
    checkOp?.end();
    if (!check.pass) {
      logger.warn('merge: post-merge check failed; discarding isolated merge', { 'merge.oid': mergeOid });
      const message = postMergeRedMessage(input.taskBranch, input.baseBranch, check.output);
      return { kind: 'escalated', reason: 'post-merge-red', message, rawOutput: check.output };
    }
    emitStep(deps, { step: 'post-check-passed', mergeOid });
  } else {
    emitStep(deps, { step: 'post-check-skipped', mergeOid });
  }

  return { kind: 'checked', mergeOid };
}

interface ReconcileConflict {
  kind: 'reconcile-conflict';
  currentTip: string;
  paths: string[];
  unsupported: boolean;
}

type PublishResult = { kind: 'published'; mergeOid: string } | ReconcileConflict | { kind: 'write-failed'; detail: string };

async function fitToBase({ input, mergeOid, baseTipOid }: BuiltMerge): Promise<{ kind: 'fits'; tip: string; mergeOid: string } | ReconcileConflict> {
  const tip = await readBaseTip(input);
  if (tip === baseTipOid) return { kind: 'fits', tip, mergeOid };
  const reconciled = await Git.reconcileMerge(input.baseDir, tip, mergeOid);
  if (reconciled.ok) return { kind: 'fits', tip, mergeOid: reconciled.mergeOid };
  return {
    kind: 'reconcile-conflict',
    currentTip: tip,
    paths: 'paths' in reconciled ? reconciled.paths : [],
    unsupported: 'unsupported' in reconciled,
  };
}

/** A failed push that left the base where it was is final; if the base moved, reconcile the original build again (ADR-0040). */
async function pushToRemote(merge: BuiltMerge, remote: string, deps: MergeBuildDeps): Promise<PublishResult> {
  const { input, baseTipOid } = merge;
  for (let attempt = 1; attempt <= MAX_PUSH_ATTEMPTS; attempt++) {
    const fitted = await fitToBase(merge);
    if (fitted.kind === 'reconcile-conflict') return fitted;
    const { tip, mergeOid } = fitted;
    const pushed = await Git.pushToRemoteBranch(input.baseDir, remote, mergeOid, input.baseBranch);
    if (!pushed.ok) {
      const tipAfter = await readBaseTip(input).catch(() => tip);
      const alreadyPushed = await Git.isAncestor(input.baseDir, tipAfter, mergeOid);
      if (!alreadyPushed && tipAfter === tip) return { kind: 'write-failed', detail: pushed.detail };
      if (!alreadyPushed) {
        logger.warn('merge: remote base moved before the push; reconciling onto it', { 'merge.repo': input.baseDir, 'merge.base_branch': input.baseBranch, 'merge.attempt': attempt });
        continue;
      }
    }
    if (tip !== baseTipOid) emitStep(deps, { step: 'reconciled', fromBase: baseTipOid, toBase: tip, mergeOid });
    return { kind: 'published', mergeOid };
  }
  return { kind: 'write-failed', detail: `it kept moving; gave up after ${MAX_PUSH_ATTEMPTS} push attempts` };
}

/** A lost ref write means a writer outside the lock moved the tip: reconcile the original build again, never reject (ADR-0040). */
async function publish(merge: BuiltMerge, deps: MergeBuildDeps): Promise<PublishResult> {
  const { input, baseTipOid } = merge;
  if (input.remote !== undefined) return pushToRemote(merge, input.remote, deps);
  for (;;) {
    const fitted = await fitToBase(merge);
    if (fitted.kind === 'reconcile-conflict') return fitted;
    const { tip, mergeOid: toPublish } = fitted;

    const checkoutDir = await Git.branchCheckedOutAt(input.baseDir, input.baseBranch);
    const dirtyPaths = checkoutDir !== null ? await captureDirtyPaths(checkoutDir) : null;
    const cas = await Git.casUpdateRef(input.baseDir, input.baseBranch, toPublish, tip);
    if (!cas.ok) {
      const tipAfter = await Git.revParse(input.baseDir, input.baseBranch);
      if (tipAfter !== tip) {
        logger.warn('merge: lost the publish race to a writer outside the lock; re-reading the tip and reconciling again', {
          'merge.repo': input.baseDir,
          'merge.base_branch': input.baseBranch,
        });
        continue;
      }
      return { kind: 'write-failed', detail: cas.detail ?? 'update-ref failed' };
    }

    if (tip !== baseTipOid) emitStep(deps, { step: 'reconciled', fromBase: baseTipOid, toBase: tip, mergeOid: toPublish });

    if (checkoutDir !== null) {
      try {
        const sync = await syncBaseCheckout(checkoutDir, dirtyPaths!, tip, toPublish);
        emitStep(deps, {
          step: 'checkout-synced',
          mergeOid: toPublish,
          mergedPaths: sync.mergedPaths,
          keptPaths: sync.keptPaths,
          ...(sync.error !== undefined ? { error: sync.error } : {}),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn('merge: syncing the base checkout after a successful merge failed', {
          'merge.repo': input.baseDir,
          'merge.oid': toPublish,
          error: message,
        });
        emitStep(deps, { step: 'checkout-synced', mergeOid: toPublish, mergedPaths: [], keptPaths: [], error: message });
      }
    }

    return { kind: 'published', mergeOid: toPublish };
  }
}

function escalatedOutcome({ kind, reason, message }: MergeBuildFailure): MergePolicyOutcome {
  return { kind, reason, message };
}

async function buildOnto(input: MergePolicyInput, deps: MergeBuildDeps, baseTipOid: string): Promise<MergeBuildOutcome> {
  const checked = await withEphemeralMergeWorktree(
    {
      repoDir: input.baseDir,
      baseTipOid,
      onRemoveError: ({ error, worktreeDir: adminPath }) => {
        logger.warn('merge: removing the isolated worktree failed', {
          'merge.repo': input.baseDir,
          'merge.admin_path': adminPath,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    },
    (adminPath) => criticalSection({ ...input, baseDir: adminPath }, deps),
  );
  return checked.kind === 'checked' ? { kind: 'built', merge: { input, mergeOid: checked.mergeOid, baseTipOid } } : checked;
}

/** Call without the base-checkout lock: a resolve turn can take minutes. */
export async function buildMerge(input: MergePolicyInput, deps: MergeBuildDeps): Promise<MergeBuildOutcome> {
  return buildOnto(input, deps, await readBaseTip(input));
}

async function withPublishLock<T>(repoDir: string, work: () => Promise<T>): Promise<T> {
  const waitOp = startActiveChildOperation('merge.lock-wait', { 'merge.repo': repoDir });
  logger.debug('merge: awaiting base checkout lock', { 'merge.repo': repoDir });
  return withBaseCheckoutLock(repoDir, async () => {
    waitOp?.end();
    logger.debug('merge: base checkout lock acquired', { 'merge.repo': repoDir });
    const holdOp = startActiveChildOperation('merge.lock-hold', { 'merge.repo': repoDir });
    try {
      return await within(holdOp, work);
    } finally {
      holdOp?.end();
      logger.debug('merge: base checkout lock released', { 'merge.repo': repoDir });
    }
  });
}

function withPublishLocks<T>(repoDirs: readonly string[], work: () => Promise<T>): Promise<T> {
  return inLockOrder(repoDirs).reduceRight<() => Promise<T>>((inner, dir) => () => withPublishLock(dir, inner), work)();
}

export interface PendingMerge {
  merge: BuiltMerge;
  deps: MergeBuildDeps;
  onMerged?: (mergeOid: string) => void;
}

type PublishFailure = Omit<Extract<MergePolicyOutcome, { kind: 'escalated' }>, 'kind'>;

export type PublishMergesOutcome =
  | { kind: 'merged'; mergeOids: string[] }
  | ({ kind: 'stopped'; index: number; thrown?: unknown } & PublishFailure);

interface PublishSlot extends PendingMerge {
  mergeOid: string | null;
  reconcileRebuilds: number;
  unsupportedRebuilds: number;
}

type PublishBlock =
  | { kind: 'conflict'; slot: PublishSlot; conflict: ReconcileConflict }
  | { kind: 'stopped'; slot: PublishSlot; failure: PublishFailure; thrown?: unknown };

async function guarded(slot: PublishSlot, step: () => Promise<PublishBlock | null>): Promise<PublishBlock | null> {
  try {
    return await step();
  } catch (thrown) {
    return { kind: 'stopped', slot, failure: { reason: 'write-failed', message: errorMessage(thrown) }, thrown };
  }
}

async function firstBlock(slots: readonly PublishSlot[], step: (slot: PublishSlot) => Promise<PublishBlock | null>): Promise<PublishBlock | null> {
  for (const slot of slots) {
    const block = await guarded(slot, () => step(slot));
    if (block) return block;
  }
  return null;
}

async function checkFit(slot: PublishSlot): Promise<PublishBlock | null> {
  const fitted = await fitToBase(slot.merge);
  return fitted.kind === 'fits' ? null : { kind: 'conflict', slot, conflict: fitted };
}

async function publishSlot(slot: PublishSlot): Promise<PublishBlock | null> {
  const { baseBranch, remote } = slot.merge.input;
  const published = await publish(slot.merge, slot.deps);
  if (published.kind === 'reconcile-conflict') return { kind: 'conflict', slot, conflict: published };
  if (published.kind === 'write-failed') {
    return { kind: 'stopped', slot, failure: { reason: 'write-failed', message: `Couldn't ${remote === undefined ? `update ${baseBranch}` : `push ${baseBranch} to ${remote}`}: ${published.detail}` } };
  }
  slot.mergeOid = published.mergeOid;
  slot.onMerged?.(published.mergeOid);
  return null;
}

async function rebuildSlot(slot: PublishSlot, { currentTip, paths, unsupported }: ReconcileConflict): Promise<PublishBlock | null> {
  const { merge, deps } = slot;
  const { input } = merge;
  const stopped = (failure: PublishFailure): PublishBlock => ({ kind: 'stopped', slot, failure });
  emitStep(deps, { step: 'rebuilding', fromBase: merge.baseTipOid, toBase: currentTip, paths });
  logger.warn('merge: reconcile conflict; rebuilding onto the new base tip', {
    'merge.repo': input.baseDir,
    'merge.base_branch': input.baseBranch,
    'merge.unsupported': unsupported,
  });
  if (unsupported) {
    slot.unsupportedRebuilds++;
    if (slot.unsupportedRebuilds > UNSUPPORTED_GIT_MAX_REBUILDS) return stopped({ reason: 'conflict', message: unsupportedGitMessage(input.taskBranch, input.baseBranch, UNSUPPORTED_GIT_MAX_REBUILDS) });
  } else {
    slot.reconcileRebuilds++;
    if (slot.reconcileRebuilds > MAX_RECONCILE_REBUILDS) return stopped({ reason: 'conflict', message: reconcileConflictMessage(input.taskBranch, input.baseBranch, MAX_RECONCILE_REBUILDS) });
  }
  const rebuilt = await buildOnto(input, deps, currentTip);
  if (rebuilt.kind === 'escalated') return stopped({ reason: rebuilt.reason, message: rebuilt.message });
  slot.merge = rebuilt.merge;
  return null;
}

/**
 * Holds every repo's lock and moves no base until every merge fits its own (ADR-0060). Git cannot write several repos
 * atomically, so a stop can still leave earlier ones published. Call without the locks if a rebuild can run resolve turns.
 */
export async function publishMerges(pending: readonly PendingMerge[]): Promise<PublishMergesOutcome> {
  const slots = pending.map((entry): PublishSlot => ({ ...entry, mergeOid: null, reconcileRebuilds: 0, unsupportedRebuilds: 0 }));
  for (;;) {
    const waiting = slots.filter(({ mergeOid }) => mergeOid === null);
    let block = await withPublishLocks(
      waiting.map(({ merge }) => merge.input.baseDir),
      async () => (waiting.length > 1 ? await firstBlock(waiting, checkFit) : null) ?? firstBlock(waiting, publishSlot),
    );
    if (block === null) return { kind: 'merged', mergeOids: slots.flatMap(({ mergeOid }) => mergeOid ?? []) };
    if (block.kind === 'conflict') {
      const { slot, conflict } = block;
      block = await guarded(slot, () => rebuildSlot(slot, conflict));
    }
    if (block?.kind === 'stopped') {
      const { slot, failure } = block;
      return { kind: 'stopped', index: slots.indexOf(slot), ...failure, ...('thrown' in block ? { thrown: block.thrown } : {}) };
    }
  }
}

export async function publishMerge(merge: BuiltMerge, deps: MergeBuildDeps): Promise<MergePolicyOutcome> {
  const outcome = await publishMerges([{ merge, deps }]);
  if (outcome.kind === 'merged') return { kind: 'merged', mergeOid: outcome.mergeOids[0]! };
  if ('thrown' in outcome) throw outcome.thrown;
  return { kind: 'escalated', reason: outcome.reason, message: outcome.message };
}

export async function runMergePolicy(input: MergePolicyInput, deps: MergePolicyDeps): Promise<MergePolicyOutcome> {
  const mergeOp = startActiveChildOperation('merge', {
    'merge.mechanism': 'policy',
    'merge.base_branch': input.baseBranch,
    'merge.task_branch': input.taskBranch,
    ...(input.spanAttributes ?? {}),
  });
  return within(mergeOp, async () => {
    try {
      logger.info('merge: starting', {
        'merge.base_branch': input.baseBranch,
        'merge.task_branch': input.taskBranch,
        'merge.conflict_resolve_turns': input.conflictResolveTurns,
        'merge.post_merge_check': input.postMergeCheck,
      });
      emitStep(deps, { step: 'started', baseBranch: input.baseBranch, taskBranch: input.taskBranch });

      const built = await buildMerge(input, deps);
      const outcome = built.kind === 'built' ? await publishMerge(built.merge, deps) : escalatedOutcome(built);

      if (outcome.kind === 'escalated') {
        logger.warn('merge: escalating', { 'merge.reason': outcome.reason });
        await deps.escalate(outcome.message);
        mergeOp?.update({ 'merge.outcome': 'escalated', 'merge.reason': outcome.reason });
        emitStep(deps, { step: 'escalated', reason: outcome.reason, message: outcome.message });
      } else {
        logger.info('merge: merged', { 'merge.oid': outcome.mergeOid });
        mergeOp?.update({ 'merge.outcome': 'merged', 'merge.oid': outcome.mergeOid });
        emitStep(deps, { step: 'merged', mergeOid: outcome.mergeOid });
      }

      mergeOp?.end();
      return outcome;
    } catch (error) {
      logger.error('merge: failed', { 'merge.error': error instanceof Error ? error.message : String(error) });
      mergeOp?.fail(error);
      throw error;
    }
  });
}
