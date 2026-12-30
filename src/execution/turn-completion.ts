import { Git } from './git.js';
import { observedModelMismatch, type AttemptUsage } from './usage.js';
import { AcpDriver, AcpPromptTimeoutError, AcpTurnFailedError, type PromptResult } from '../acp/driver.js';
import { AcpConnectionClosedError } from '../acp/connection.js';
import type { ActiveRun } from './active-runs.js';
import type { GuardrailSupervisor } from './guardrail-supervisor.js';
import type { TurnListeners } from './turn-listeners.js';
import type { TaskRow, AttemptRow } from '../db/schema.js';
import type { Workspace } from './runner.js';
import type { AttemptStore } from '../domain/attempts.js';
import type { StepArchiveWriter } from '../archive/task-archive.js';

export type RunEventRecorder = (type: 'permission_request' | 'lifecycle', payload: unknown) => void;

export interface TurnCompletionDeps {
  attempts: AttemptStore;
}

export class TurnCompletion {
  constructor(private readonly deps: TurnCompletionDeps) {}

  async drivePromptCycle(input: {
    driver: AcpDriver;
    active: ActiveRun;
    guardrails: GuardrailSupervisor;
    listeners: TurnListeners;
    promptText: string;
    /** An operator steer accepted before this turn existed, folded into `promptText`. */
    operatorSeed?: string | undefined;
    record: RunEventRecorder;
    /** Runs once, immediately before the turn's first prompt goes to the Harness. */
    onFirstPrompt?: (() => Promise<void>) | undefined;
  }): Promise<{ result: PromptResult; connectionGone: boolean; failure: AcpTurnFailedError | null; escalating: string | null; operatorSeedDelivered: boolean; promptSent: boolean }> {
    const { driver, active, guardrails, listeners, record } = input;
    let escalating: string | null = null;
    // A pause requested before this turn's first prompt: bail before promptText — including
    // input.operatorSeed — ever reaches the harness. The caller must put the seed back rather
    // than treat it as delivered (ADR-0005 §6).
    if (active.pauseRequested) return { result: {}, connectionGone: false, failure: null, escalating: null, operatorSeedDelivered: false, promptSent: false };
    const timedPromptTurn = (text: string, lifecycle?: PromptLifecycle) => this.deps.attempts.measureAgentTurn(
      active.attemptId, () => promptTurn(driver, text, record, listeners.archive, lifecycle),
    );
    active.steerable = true;
    let connectionGone = false;
    if (input.operatorSeed !== undefined) record('lifecycle', { event: 'steer_delivered', text: input.operatorSeed });
    await input.onFirstPrompt?.();
    const first = await timedPromptTurn(input.promptText);
    connectionGone ||= first.connectionGone;
    let failure = first.failure;
    let result: PromptResult = first.result ?? {};
    const promptSteer = async (steer: ActiveRun['steerQueue'][number]): Promise<void> => {
      deliverSteer(steer, record);
      const turn = await timedPromptTurn(steer.text);
      connectionGone ||= turn.connectionGone;
      failure = turn.failure;
      if (turn.result) result = turn.result;
    };
    active.idle = true;
    while (!listeners.stoppedShort && !connectionGone) {
      const boundary = await this.checkBoundary(active, guardrails);
      if (boundary.stop) {
        escalating = boundary.escalating;
        break;
      }
      if (failure) break;
      const steer = active.steerQueue.shift();
      if (steer === undefined) break;
      active.idle = false;
      await promptSteer(steer);
      active.idle = true;
    }
    active.idle = false;
    active.steerable = false;
    while (!connectionGone && !failure && !active.externallySettled && !escalating && !listeners.stoppedShort && active.steerQueue.length > 0) {
      await promptSteer(active.steerQueue.shift()!);
    }
    return { result, connectionGone, failure, escalating, operatorSeedDelivered: input.operatorSeed !== undefined, promptSent: true };
  }

  private async checkBoundary(active: ActiveRun, guardrails: GuardrailSupervisor): Promise<{ stop: boolean; escalating: string | null }> {
    if (active.externallySettled) return { stop: true, escalating: null };
    if (active.pauseRequested && active.steerQueue.length === 0) return { stop: true, escalating: null };
    if (active.escalateReason) return { stop: true, escalating: `the agent asked for a human: ${active.escalateReason}` };
    return { stop: await guardrails.checkProgressAtBoundary(), escalating: null };
  }

  async stampVerifiedHead(input: { run: AttemptRow; workspace: Workspace }): Promise<void> {
    const { run, workspace } = input;
    const dirty = !workspace.startDirty && (await Git.isDirty(workspace.cwd).catch(() => false));
    const head = await Git.revParse(workspace.cwd, 'HEAD').catch(() => null);
    const hasOwnCommits = head
      ? workspace.baseRev
        ? (await Git.commitsAhead(workspace.cwd, workspace.baseRev, head)) > 0
        : true
      : false;
    if (head && (hasOwnCommits || dirty || (await this.childRepoChanged(workspace)))) await this.deps.attempts.update(run.id, { verifiedHeadOid: head });
  }

  private async childRepoChanged(workspace: Workspace): Promise<boolean> {
    for (const { dir, baseOid, dirty } of workspace.childRepoStarts ?? []) {
      if ((await Git.headOid(dir).catch(() => baseOid)) !== baseOid) return true;
      if (!dirty && (await Git.isDirty(dir).catch(() => false))) return true;
    }
    return false;
  }
}

/** A lifecycle event emitted when this prompt is sent, enriched with where its Resolved Prompt was archived. */
export type PromptLifecycle = { event: string; [key: string]: unknown };

export async function promptTurn(
  driver: AcpDriver,
  text: string,
  record: (type: 'permission_request' | 'lifecycle', payload: unknown) => void,
  archive?: StepArchiveWriter,
  lifecycle?: PromptLifecycle,
): Promise<{ result: PromptResult | null; connectionGone: boolean; failure: AcpTurnFailedError | null }> {
  if (archive) {
    record('lifecycle', { event: 'prompt_sent' });
    const index = archive.appendPrompt(text);
    if (lifecycle) {
      const promptIndex = await index;
      record('lifecycle', promptIndex != null ? { ...lifecycle, locator: archive.promptLocator, promptIndex } : lifecycle);
    }
  } else if (lifecycle) {
    record('lifecycle', lifecycle);
  }
  try {
    return { result: await driver.prompt([{ type: 'text', text }]), connectionGone: false, failure: null };
  } catch (err) {
    if (err instanceof AcpTurnFailedError) return { result: err.result, connectionGone: false, failure: err };
    if (err instanceof AcpPromptTimeoutError) {
      record('lifecycle', { event: 'turn-timeout', reason: err.message });
      return { result: null, connectionGone: false, failure: null };
    }
    if (err instanceof AcpConnectionClosedError) {
      record('lifecycle', { event: 'turn-eof', reason: err.message });
      return { result: null, connectionGone: true, failure: null };
    }
    throw err;
  }
}

export function noteModelMismatch(
  task: TaskRow,
  usage: AttemptUsage | null,
  record: (type: 'permission_request' | 'lifecycle', payload: unknown) => void,
): void {
  const observed = usage ? observedModelMismatch(task.model, usage.models) : null;
  if (observed) record('lifecycle', { event: 'model_mismatch', expected: task.model, observed });
}

function deliverSteer(steer: ActiveRun['steerQueue'][number], record: RunEventRecorder): void {
  record('lifecycle', { event: 'steer_delivered', text: steer.text });
  steer.onDelivered?.();
}
