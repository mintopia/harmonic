import { AcpTurnFailedError } from '../acp/driver.js';
import { usageFromAcp } from './usage.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AcpInitializeResult } from '../acp/driver.js';
import type { AppConfig, HarnessConfig, VerificationCommand } from '../config.js';
import { harnessLabel, isHarnessId, isPodHarness } from '../domain/harness.js';
import { HOME_REPO_PATH, type AttemptRow, type TaskOrigin, type TaskRepo, type TaskRow, type WorkflowStepOutcome } from '../db/schema.js';
import type { TrackerRef } from '../tracker/adapter.js';
import type { VarRecord } from '../domain/workflow-vars.js';
import type { WorkflowEntry } from '../domain/workflow-library-store.js';
import { evaluateCondition, findInterpolations, interpolate, type ExpressionContext, type Value } from '../domain/workflow-expression.js';
import { agentStepWith, criticStepWith, definitionIsMixed, parseWorkflow, resolveAttemptsMax, stepRunsInWorkspace, stepTarget, workflowRunsOn, type WorkflowStepDefinition } from '../domain/workflow.js';
import { snapshotVars } from '../domain/workflow-vars.js';
import type { ModelOptionResolution } from '../domain/model-options.js';
import { harnessConfig, resolveRoute, type ResolvedRoute } from '../domain/route.js';
import { stepRunOwnerKey, type StepRunOwner, type WorkflowStepOutputs, type WorkflowStepRunStore } from '../domain/workflow-step-runs.js';
import { maskSecrets } from '../secrets/mask.js';
import { bestEffort, errorMessage } from '../error-handling.js';
import type { CriticDriveRequest, CriticDriveResult } from '../verification/critic.js';
import { exitCodeToVerdict, OUTPUT_CHAR_CAP, type CommandSpawn } from '../verification/command-verifier.js';
import type { MergeIntoBaseOutcome } from './branch-merge.js';
import type { StepRunArchiveRef } from '../archive/task-archive.js';
import { forEachYielding } from '../reliability/yield.js';
import { withBaseCheckout, type BaseCheckout } from './base-checkout.js';
import { baseRefs, branchChanged, changedReposEnv, changedSince } from './changed-repos.js';
import { Git } from './git.js';
import { assertOwnRepo, namingChildRepo, retireTaskWorktree } from './task-worktree.js';
import { WorktreeKeptError } from './unsaved-clones.js';
import { HARNESS_CREDENTIALS, LOCAL_TARGET } from './execution-targets.js';
import { ticketBranch, type PodOpener } from './pod-opener.js';
import type { PodRepoState, PodSession, RebasedRepo, ReposRebase } from './pod-session.js';
import type { PodTranscripts } from './pod-transcript.js';
import type { PullRequestRepo, PullRequestsResult } from './pull-requests.js';
import { buildWorkflowCriticPrompt, renderAgentPrompt, withChildRepos, type RepoRevision } from './prompt-assembly.js';
import { appendFeedback, type DriveFields } from './prompt-template.js';
import type { EnginePrompts } from '../domain/bundled-prompts.js';
import { PROMPT_CODE_PATTERN } from '../domain/prompt-library.js';
import { parseCriticOutput } from '../verification/critic-schema.js';

/** What the engine reads of the thing it runs on: a Task row, or an Epic. */
export interface EngineSubject {
  id?: number;
  epicRef?: TrackerRef;
  workflowRef: string | null;
  workflowVars: VarRecord | null;
  prompt: string;
  feedback: string | null;
  trackerTitle: string | null;
  trackerBody: string | null;
  trackerLabels: string[] | null;
  trackerRef: TrackerRef | null;
  origin: TaskOrigin;
  workspaceId: number | null;
  workingDir: string;
  repos?: TaskRepo[] | null;
}

export interface EpicSubject extends EngineSubject {
  epicRef: TrackerRef;
  workspaceId: number;
}

export function stepRunOwner(subject: EngineSubject): StepRunOwner {
  if (subject.epicRef !== undefined && subject.workspaceId !== null) return { workspaceId: subject.workspaceId, epicRef: subject.epicRef };
  if (subject.id !== undefined) return { taskId: subject.id };
  throw new Error('workflow subject has neither a Task id nor an Epic ref');
}

export const ONLY_THE_AGENT_COMMITS = 'only the agent commits';
export const UNCOMMITTED_AFTER_AGENT = 'uncommitted changes remain after the agent turn';
export const DEFAULT_CONTINUE_PROMPT = 'You have uncommitted changes in the worktree. Commit your work with a clear message, then stop.';
const DEFAULT_AGENT_TIMEOUT_MS = 60 * 60 * 1000;
export const CRITIC_CHANGED_THE_WORK = 'a critic must not change the work it judges';
const DEFAULT_CRITIC_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_RUN_TIMEOUT_SECONDS = 600;
const ESCALATION_OUTPUT_CHARS = 4000;
const POD_GIT_TIMEOUT_MS = 60_000;

/** An agent step carries `task`, `run` and `stepRunId` so the driver can run a full session turn; a critic request carries none. */
export interface AgentDriveRequest<S extends EngineSubject = TaskRow> extends CriticDriveRequest {
  task?: S;
  run?: AttemptRow;
  stepRunId?: number;
  stepId?: string;
  pass?: number | null;
}

export interface AgentDriveResult extends CriticDriveResult {
  /** The turn did not finish: 'paused' by the operator, 'settled' by a guardrail trip or cancel. */
  halt?: 'paused' | 'settled';
  /** The agent asked to escalate with this reason. */
  escalate?: string;
}

export interface AgentDrive<S extends EngineSubject = TaskRow> {
  run(req: AgentDriveRequest<S>): Promise<AgentDriveResult>;
}

export interface WorkflowEngineDeps<S extends EngineSubject = TaskRow> {
  library: { getVersion(name: string, version: number): Promise<WorkflowEntry> };
  stepRuns: WorkflowStepRunStore;
  spawn: CommandSpawn;
  secrets: (task: S) => Promise<Record<string, string>>;
  workspaceName?: (task: S) => Promise<string>;
  cwdFor: (task: S) => string;
  baseBranchFor: (task: S) => Promise<string>;
  syncBases?: (task: S) => Promise<void>;
  mergeBranch?: (task: S, run: AttemptRow) => Promise<MergeIntoBaseOutcome>;
  openPullRequests?: (task: S, run: AttemptRow, repos: readonly PullRequestRepo[]) => Promise<PullRequestsResult>;
  closeTicket?: (task: S, comment: string | undefined) => Promise<boolean>;
  markTicketClosePending?: (task: S) => Promise<void>;
  commentOnTicket?: (task: S, body: string) => Promise<boolean>;
  escalate: (task: S, run: AttemptRow, reason: string) => Promise<void>;
  complete: (task: S, run: AttemptRow) => Promise<void>;
  onStepChanged?: (owner: StepRunOwner) => void;
  boundary?: (task: S) => Promise<boolean>;
  agent: {
    drive: AgentDrive<S>;
    getConfig: () => Pick<AppConfig, 'harnesses'>;
    prompts: () => EnginePrompts;
    route: (task: S) => Promise<ResolvedRoute>;
    resolveOption: (task: S, code: string) => Promise<ModelOptionResolution>;
    resolvePrompt: (text: string) => Promise<string>;
    promptFields: (task: S) => Promise<DriveFields & Record<string, string>>;
    healFields?: (task: S, heal: { reason: string; output: string }) => { reason: string; output: string };
    timeoutMs?: number;
    criticTimeoutMs?: number;
  };
  runTimeoutMs?: number;
  pods?: PodOpener<S>;
  stepOutputLog?: (task: S, run: AttemptRow, ref: StepRunArchiveRef) => Promise<{ path: string } | null>;
  recordDiff?: (task: S, run: AttemptRow) => Promise<void>;
  recordSession?: (task: S, input: { harness: HarnessConfig; harnessId: string; model: string; cwd: string; harnessSessionId: string; initialize: AcpInitializeResult }) => Promise<number | null>;
  podTranscripts?: PodTranscripts<S>;
}

interface StepResult {
  outcome: WorkflowStepOutcome;
  summary: string;
  stdout: string;
  exitCode: number | null;
  output: string;
  outputs?: Partial<WorkflowStepOutputs>;
  configFailure?: true;
  halt?: true;
}

type FailedStep = StepResult & { stepId: string };

interface StepFailure {
  outcome: WorkflowStepOutcome;
  reason: string;
  output: string;
  configFailure?: true;
}

interface AgentRunState {
  route?: Promise<ResolvedRoute>;
  session?: { key: string; id: string };
}

interface RunContext<S extends EngineSubject> {
  task: S;
  run: AttemptRow;
  ref: string;
  secrets: string[];
  latest: Map<string, { outcome: WorkflowStepOutcome | null }>;
  stepsContext: Record<string, Value>;
  context: ExpressionContext;
  agentState: AgentRunState;
  halted: boolean;
  pod?: PodSession;
  podTarget?: string;
  coldPod?: boolean;
  mixed: boolean;
  usesPods: boolean;
  runsOn: string | undefined;
  image: string | undefined;
  location: string;
  mover: Promise<void>;
}

interface GitMark {
  head: string | null;
  branch: string;
  branchOid: string | null;
  commits: number;
}

interface RepoCheckout {
  path: string;
  dir: string;
}

type RecordedCheckout = TaskRepo & RepoCheckout;

type OkRoute = Extract<ResolvedRoute, { ok: true }>;

interface AttemptedStep {
  result: StepResult;
  pod: PodSession | undefined;
  ownPod: PodSession | undefined;
}

const MAX_POD_LOSS_RETRIES = 1;

const WORK_ACTIONS: ReadonlySet<string> = new Set(['run', 'command', 'rebase', 'agent', 'critic']);

interface PlacedPod<S extends EngineSubject> {
  pod: PodSession | undefined;
  ownPod: PodSession | undefined;
  stepCtx: RunContext<S>;
}

interface AgentSite<S extends EngineSubject> {
  ctx: RunContext<S>;
  step: WorkflowStepDefinition;
  stepRunId: number;
  pass: number | null;
  pod: PodSession | undefined;
  route: OkRoute;
  cwd: string;
}

const maskerFor = (secrets: string[]) => (text: string): string => maskSecrets(text, secrets);

const inconclusiveStep = (summary: string, mask: (text: string) => string): StepResult => ({ outcome: 'inconclusive', summary: mask(summary), stdout: '', exitCode: null, output: '' });

const gitMarkMoved = (before: GitMark, after: GitMark): boolean =>
  before.head !== after.head || before.branch !== after.branch || before.branchOid !== after.branchOid || before.commits !== after.commits;

const movedRepos = (before: ReadonlyMap<string, GitMark>, after: ReadonlyMap<string, GitMark>): string[] =>
  [...after].filter(([path, mark]) => gitMarkMoved(before.get(path)!, mark)).map(([path]) => path);

const childPaths = (paths: readonly string[]): string[] => paths.filter((path) => path !== HOME_REPO_PATH);

function namingChildRepos(summary: string, paths: readonly string[]): string {
  const children = childPaths(paths);
  return children.length === 0 ? summary : `${summary} (${children.join(', ')})`;
}

/** Git status in the Home Repo never shows a Child Repo's changes, so the nudge has to name it. */
function namingDirtyRepos(prompt: string, paths: readonly string[]): string {
  if (childPaths(paths).length === 0) return prompt;
  return `${prompt}\n\nThe uncommitted changes are in these git repositories. Commit in each one:\n${paths.map((path) => `- ${path === HOME_REPO_PATH ? `${path} (the Home Repo)` : path}`).join('\n')}`;
}

async function changedAmong<R extends RepoCheckout>(repos: readonly R[], changed: (repo: R) => Promise<boolean>): Promise<string[]> {
  const paths: string[] = [];
  await forEachYielding(repos, async (repo) => {
    assertOwnRepo(repo.path, repo.dir);
    if (await namingChildRepo(repo.path, () => changed(repo))) paths.push(repo.path);
  });
  return paths;
}

const strayCommits = (paths: readonly string[], branch: string): string => `these Child Repos have commits that are not on ${branch}: ${paths.join(', ')}. Nothing was published`;

const podRevision = ({ headOid, ...repo }: PodRepoState): RepoRevision => ({ ...repo, candidateOid: headOid });

async function repoRevisions(repos: readonly RecordedCheckout[], pod?: PodSession): Promise<RepoRevision[]> {
  if (repos.length <= 1) return [];
  if (pod) return (await pod.repoStates()).map(podRevision);
  const revisions: RepoRevision[] = [];
  for (const { dir, ...repo } of repos) revisions.push({ ...repo, candidateOid: await Git.headOid(dir), dirty: await Git.isDirty(dir) });
  return revisions;
}

function criticVerdict(rawOutput: string, output: string, mask: (text: string) => string): StepResult {
  const parsed = parseCriticOutput(rawOutput);
  if (!parsed.ok) return { outcome: 'inconclusive', summary: mask(parsed.reason), stdout: output, exitCode: null, output, outputs: { verdict: 'inconclusive', reason: mask(parsed.reason) } };
  const { verdict, summary, findings } = parsed.value;
  return { outcome: verdict, summary: mask(summary), stdout: output, exitCode: null, output, outputs: { verdict, reason: mask(summary), findings: (findings ?? []).map(mask) } };
}

function rebaseStep(result: ReposRebase, namesRepos: boolean, mask: (text: string) => string): StepResult {
  const homeSha = (repos: readonly RebasedRepo[]): string | null => repos.find(({ path }) => path === HOME_REPO_PATH)?.baseSha ?? null;
  if (result.ok) {
    const onto = result.rebased.map(({ path, baseSha }) => (path === HOME_REPO_PATH ? baseSha : `${baseSha} in ${path}`));
    return { outcome: 'pass', summary: `rebased onto ${onto.join(', ')}`, stdout: '', exitCode: 0, output: '', outputs: { baseSha: homeSha(result.rebased) ?? '', conflictedFiles: [] } };
  }
  const isHome = result.path === HOME_REPO_PATH;
  const baseSha = isHome ? result.baseSha : homeSha(result.rebased);
  const detail = mask(result.detail);
  const named = !namesRepos ? '' : isHome ? ' in the Home Repo' : ` in Child Repo ${result.path}`;
  const conflictedFiles = isHome ? result.conflictedFiles : result.conflictedFiles.map((file) => `${result.path}/${file}`);
  const outputs = { ...(baseSha === null ? {} : { baseSha }), conflictedFiles };
  if (!result.conflict) return { outcome: 'inconclusive', summary: named ? `rebase failed${named}: ${detail}` : detail, stdout: '', exitCode: null, output: detail, outputs };
  const where = result.conflictedFiles.join(', ') || 'the working copy';
  return { outcome: 'conflict', summary: named ? `rebase conflict${named}: ${where}` : `rebase conflict in ${where}`, stdout: '', exitCode: null, output: detail, outputs };
}

type StepCheckpoint = NonNullable<WorkflowStepOutputs['checkpoint']>;

function maskedCheckpoint(checkpoint: StepCheckpoint, mask: (text: string) => string): StepCheckpoint {
  const masked = <T extends { error?: string }>(push: T): T => (push.error === undefined ? push : { ...push, error: mask(push.error) });
  return masked(checkpoint.childRepos ? { ...checkpoint, childRepos: checkpoint.childRepos.map(masked) } : checkpoint);
}

function checkpointFailure({ error, childRepos = [] }: StepCheckpoint): string | null {
  const failures = [...(error === undefined ? [] : [error]), ...childRepos.flatMap((child) => (child.error === undefined ? [] : [`Child Repo ${child.path}: ${child.error}`]))];
  return failures.length === 0 ? null : failures.join('; ');
}

const pushedCommits = ({ error, unchanged, childRepos = [] }: StepCheckpoint): boolean => (error === undefined && !unchanged) || childRepos.some((child) => child.error === undefined);

const stepIds = (steps: readonly WorkflowStepDefinition[]): string[] => steps.flatMap((step) => [step.id, ...(step.parallel ?? []).map((child) => child.id)]);

export function parseWorkflowRef(ref: string): { name: string; version: number } {
  const at = ref.lastIndexOf('@');
  return { name: ref.slice(0, at), version: Number(ref.slice(at + 1)) };
}

export class WorkflowEngine<S extends EngineSubject = TaskRow> {
  private readonly warmSessions = new Map<string, { key: string; id: string }>();

  private readonly healOutput = new Map<string, string>();

  constructor(private readonly deps: WorkflowEngineDeps<S>) {}

  private async prepare(task: S, run: AttemptRow, reuseSession = false): Promise<{ workflow: ReturnType<typeof parseWorkflow>; ctx: RunContext<S> }> {
    const ref = task.workflowRef!;
    const { name, version } = parseWorkflowRef(ref);
    const { text } = await this.deps.library.getVersion(name, version);
    const workflow = parseWorkflow(text, { lenient: true });
    const latest = await this.deps.stepRuns.latestByStep(stepRunOwner(task), ref);
    const secretMap = await this.deps.secrets(task);
    const stepsContext: Record<string, Value> = {};
    for (const [stepId, prior] of latest) {
      if (prior.outcome === null) continue;
      stepsContext[stepId] = { outcome: prior.outcome, outputs: prior.outputs ? (JSON.parse(prior.outputs) as Value) : {} };
    }
    const context: ExpressionContext = {
      steps: stepsContext,
      ticket: { title: task.trackerTitle ?? task.prompt, body: task.trackerBody ?? '', labels: task.trackerLabels ?? [], ref: task.trackerRef ?? '', origin: task.origin },
      attempt: { number: run.number, previousVerdict: '', failureReason: run.feedback ?? task.feedback ?? '' },
      workspace: { id: task.workspaceId ?? null, name: (await this.deps.workspaceName?.(task)) ?? '' },
      vars: snapshotVars(task.workflowVars, workflow.vars),
      secrets: secretMap,
    };
    const warm = reuseSession ? this.warmSessions.get(stepRunOwnerKey(stepRunOwner(task))) : undefined;
    const ctx: RunContext<S> = { task, run, ref, secrets: Object.values(secretMap), latest, stepsContext, context, agentState: warm ? { session: warm } : {}, halted: false, mixed: false, usesPods: workflowRunsOn(text).some((target) => target !== LOCAL_TARGET), runsOn: workflow.runsOn, image: workflow.image, location: LOCAL_TARGET, mover: Promise.resolve() };
    return { workflow, ctx };
  }

  /** `resumed` false marks a Retry: the counter and later steps start over. */
  async run(task: S, run: AttemptRow, resumed = true, reuseSession = true): Promise<void> {
    const { workflow, ctx } = await this.prepare(task, run, reuseSession);
    const runsOn = workflow.runsOn;
    ctx.mixed = definitionIsMixed(workflow);
    try {
      if (ctx.mixed) {
        await this.resumeFromCheckpoint(ctx);
      } else if (runsOn !== undefined && runsOn !== LOCAL_TARGET) {
        await this.openPod(ctx, runsOn);
        ctx.location = runsOn;
      }
    } catch (error) {
      await this.deps.escalate(task, run, maskSecrets(errorMessage(error), ctx.secrets));
      return;
    }
    try {
      await this.runWorkflow(ctx, workflow, resumed);
    } finally {
      await ctx.pod?.dispose();
    }
  }

  private async openPod(ctx: RunContext<S>, target: string): Promise<void> {
    if (!this.deps.pods) throw new Error(`workflow runs_on ${target} needs a Kubernetes Execution Target, which this engine cannot start`);
    try {
      ctx.pod = await this.deps.pods.open(ctx.task, { runsOn: target, image: ctx.image, source: 'workflow' });
    } catch (error) {
      throw new Error(`Execution Target ${target} could not start the Ticket's pod: ${errorMessage(error)}`);
    }
    ctx.podTarget = target;
    ctx.secrets.push(...ctx.pod.credentialValues);
  }

  private ticketBranchOf(task: S): string {
    if (task.id === undefined) throw new Error('only a Task hands work over between local and a pod');
    return ticketBranch(task.id);
  }

  private async relocate(ctx: RunContext<S>, step: WorkflowStepDefinition): Promise<void> {
    const target = stepRunsInWorkspace(step) ? stepTarget(step, ctx.runsOn) : undefined;
    const publishes = target === undefined && (step.uses === 'merge' || step.uses === 'open-pr' || step.uses === 'artifact');
    if (target === undefined && !publishes) return;
    const next = ctx.mover.then(() => (target === undefined ? this.publishLocal(ctx) : this.moveTo(ctx, target)));
    ctx.mover = next.catch(() => undefined);
    await next;
  }

  private async publishLocal(ctx: RunContext<S>): Promise<void> {
    if (ctx.location !== LOCAL_TARGET) return;
    await this.pushRepos(ctx.task);
  }

  private async pushRepos(task: S): Promise<void> {
    const branch = this.ticketBranchOf(task);
    for (const { path, dir, baseBranch } of await this.handoverRepos(task)) {
      await namingChildRepo(path, async () => {
        if (path !== HOME_REPO_PATH && (await Git.remoteBranchTip(dir, 'origin', branch)) === null) {
          const base = await Git.fetchRemoteBranch(dir, 'origin', baseBranch);
          if ((await Git.commitCount(dir, 'HEAD', '--not', base)) === 0) return;
        }
        await Git.pushHeadToRemoteBranch(dir, 'origin', branch);
      });
    }
  }

  /** A repo without a checkpoint never changed in a pod, so it is left alone. */
  private async pullRepos(task: S, { keepLocalCommits = false } = {}): Promise<void> {
    const branch = this.ticketBranchOf(task);
    for (const { path, dir, baseBranch } of await this.handoverRepos(task)) {
      await namingChildRepo(path, async () => {
        const tip = await Git.remoteBranchTip(dir, 'origin', branch);
        if (tip === null) return;
        await Git.fetchRemoteBranch(dir, 'origin', baseBranch);
        await Git.fetchRemoteBranch(dir, 'origin', branch);
        if (keepLocalCommits && (await Git.isAncestor(dir, 'HEAD', tip))) return;
        if ((await Git.headOid(dir)) !== tip || (await Git.isDirty(dir))) await Git.resetHardTo(dir, tip);
      });
    }
  }

  private async handoverRepos(task: S): Promise<(RepoCheckout & { baseBranch: string })[]> {
    const repos: (RepoCheckout & { baseBranch: string })[] = [];
    for (const { path, dir } of this.checkouts(task)) {
      assertOwnRepo(path, dir);
      const recorded = task.repos?.find((repo) => repo.path === path) ?? { path, baseBranch: null, baseOid: null };
      repos.push({ path, dir, baseBranch: await this.worktreeBaseBranch(task, recorded) });
    }
    return repos;
  }

  /** A checkpoint the local worktree missed would otherwise be overwritten when a resumed local step hands over. */
  private async resumeFromCheckpoint({ task }: RunContext<S>): Promise<void> {
    if (this.deps.cwdFor(task) === task.workingDir) return;
    const last = (await this.deps.stepRuns.listForOwner(stepRunOwner(task))).findLast(({ action, outcome }) => outcome !== null && outcome !== 'skipped' && WORK_ACTIONS.has(action));
    const outputs = last?.outputs ? (JSON.parse(last.outputs) as WorkflowStepOutputs) : undefined;
    if (outputs?.checkpoint) await this.pullRepos(task, { keepLocalCommits: true });
  }

  private async recordLocalDiff({ task, run }: RunContext<S>): Promise<void> {
    if (this.deps.cwdFor(task) === task.workingDir) return;
    await bestEffort(() => this.deps.recordDiff?.(task, run), { op: 'workflowEngine.recordLocalDiff', level: 'warn', context: { taskId: task.id } });
  }

  private podsHoldWork(ctx: RunContext<S>): boolean {
    return ctx.usesPods && ctx.task.id !== undefined && this.deps.cwdFor(ctx.task) !== ctx.task.workingDir && (!ctx.mixed || ctx.location !== LOCAL_TARGET);
  }

  /** The Ticket's diff and Harmonic's own git steps read the local worktree, so it follows each checkpoint. */
  private async followCheckpoint(ctx: RunContext<S>): Promise<void> {
    const { task, run } = ctx;
    if (!this.podsHoldWork(ctx)) return;
    const next = ctx.mover.then(async () => {
      await this.pullRepos(task);
      await this.deps.recordDiff?.(task, run);
    });
    ctx.mover = next.catch(() => undefined);
    await bestEffort(() => next, { op: 'workflowEngine.followCheckpoint', level: 'warn', context: { taskId: task.id } });
  }

  private async moveTo(ctx: RunContext<S>, target: string): Promise<void> {
    if (target === ctx.location) return;
    const { task } = ctx;
    if (ctx.location === LOCAL_TARGET) {
      await this.pushRepos(task);
    } else {
      if (target === LOCAL_TARGET) await this.pullRepos(task);
      await ctx.pod?.dispose();
      delete ctx.pod;
      delete ctx.podTarget;
      ctx.location = LOCAL_TARGET;
    }
    if (target !== LOCAL_TARGET) await this.openPod(ctx, target);
    ctx.location = target;
    delete ctx.agentState.session;
    this.warmSessions.delete(stepRunOwnerKey(stepRunOwner(task)));
  }

  private async runWorkflow(ctx: RunContext<S>, workflow: ReturnType<typeof parseWorkflow>, resumed: boolean): Promise<void> {
    const { task, run } = ctx;
    const { start, end } = workflow.attempts;
    if (!resumed) {
      for (const id of stepIds(workflow.steps.slice(start))) {
        ctx.latest.delete(id);
        delete ctx.stepsContext[id];
      }
    }
    if (await this.runSteps(ctx, workflow.steps.slice(0, start), 0, 'escalate')) return;
    if (ctx.halted) return;
    if (!(await this.runAttemptsBlock(ctx, workflow, workflow.steps.slice(start, end), !resumed))) return;
    if (await this.runSteps(ctx, workflow.steps.slice(end), end, 'escalate')) return;
    if (ctx.halted) return;
    await this.deps.complete(task, run);
    await this.runSteps(ctx, workflow.cleanup ?? [], workflow.steps.length, 'record');
    this.warmSessions.delete(stepRunOwnerKey(stepRunOwner(task)));
  }

  async acceptFailed(task: S): Promise<void> {
    await this.deps.stepRuns.acceptFailed(stepRunOwner(task), task.workflowRef!);
    this.deps.onStepChanged?.(stepRunOwner(task));
  }

  async close(task: S, run: AttemptRow): Promise<void> {
    const { workflow, ctx } = await this.prepare(task, run);
    this.warmSessions.delete(stepRunOwnerKey(stepRunOwner(task)));
    await this.runSteps(ctx, workflow.cleanup ?? [], workflow.steps.length, 'record');
  }

  private async runAttemptsBlock(ctx: RunContext<S>, workflow: ReturnType<typeof parseWorkflow>, body: readonly WorkflowStepDefinition[], fresh: boolean): Promise<boolean> {
    try {
      return await this.attemptsLoop(ctx, workflow, body, fresh);
    } finally {
      this.healOutput.delete(stepRunOwnerKey(stepRunOwner(ctx.task)));
    }
  }

  private async attemptsLoop(ctx: RunContext<S>, workflow: ReturnType<typeof parseWorkflow>, body: readonly WorkflowStepDefinition[], fresh: boolean): Promise<boolean> {
    const max = resolveAttemptsMax(workflow.attempts.max, snapshotVars(ctx.task.workflowVars, workflow.vars));
    if (!max.ok) {
      await this.deps.escalate(ctx.task, ctx.run, `workflow refused: ${max.message}`);
      return false;
    }
    const resume = fresh ? { number: 1, advance: false, previousVerdict: '', failureReason: (ctx.context.attempt as { failureReason: Value }).failureReason, failureOutput: '' } : await this.resumePoint(ctx, body, max.value);
    let { previousVerdict, failureReason, failureOutput } = resume;
    for (let number = resume.number; number <= max.value; number++) {
      ctx.context = { ...ctx.context, attempt: { number, previousVerdict, failureReason } };
      this.healOutput.set(stepRunOwnerKey(stepRunOwner(ctx.task)), failureOutput);
      if (number > resume.number || resume.advance) {
        for (const id of stepIds(body)) {
          ctx.latest.delete(id);
          delete ctx.stepsContext[id];
        }
      }
      const failure = await this.runSteps(ctx, body, workflow.attempts.start, 'return', number);
      if (failure === null) return !ctx.halted;
      if (failure.outcome === 'conflict' || failure.configFailure) return false;
      previousVerdict = failure.outcome;
      failureReason = failure.reason;
      failureOutput = failure.output;
    }
    await this.deps.escalate(ctx.task, ctx.run, `workflow attempts exhausted after ${max.value}: ${String(failureReason)}${failureOutput ? `\n${failureOutput}` : ''}`);
    return false;
  }

  private async resumePoint(ctx: RunContext<S>, body: readonly WorkflowStepDefinition[], max: number): Promise<{ number: number; advance: boolean; previousVerdict: string; failureReason: Value; failureOutput: string }> {
    const initial = (ctx.context.attempt as { failureReason: Value }).failureReason;
    const fresh = { number: 1, advance: false, previousVerdict: '', failureReason: initial, failureOutput: '' };
    const all = (await this.deps.stepRuns.listForOwner(stepRunOwner(ctx.task))).filter((row) => row.workflowRef === ctx.ref && row.attempt !== null);
    const passStart = all.findLastIndex((row, index) => index > 0 && row.attempt! < all[index - 1]!.attempt!);
    const rows = passStart < 0 ? all : all.slice(passStart);
    if (rows.length === 0) return fresh;
    const last = Math.max(...rows.map((row) => row.attempt!));
    const isFailure = (outcome: WorkflowStepOutcome | null): boolean => outcome === 'fail' || outcome === 'inconclusive' || outcome === 'conflict';
    const failureIn = (attempt: number) => rows.findLast((row) => row.attempt === attempt && isFailure(row.outcome));
    const open = stepIds(body).some((id) => isFailure(ctx.latest.get(id)?.outcome ?? null));
    if (open) {
      if (last >= max) return fresh;
      const failed = failureIn(last)!;
      return { number: last + 1, advance: true, previousVerdict: failed.outcome!, failureReason: `workflow step ${failed.stepId} ${failed.outcome}: ${failed.summary ?? ''}`, failureOutput: '' };
    }
    const earlier = last > 1 ? failureIn(last - 1) : undefined;
    return { number: last, advance: false, previousVerdict: earlier?.outcome ?? '', failureReason: earlier ? `workflow step ${earlier.stepId} ${earlier.outcome}: ${earlier.summary ?? ''}` : initial, failureOutput: '' };
  }

  /** Runs `steps`; on a non-pass outcome 'escalate' escalates and stops, 'return' hands the failure back to the attempts loop (a conflict still escalates), 'record' keeps going. Returns the failure that stopped the run, if any. */
  private async runSteps(ctx: RunContext<S>, steps: readonly WorkflowStepDefinition[], firstPosition: number, onFailure: 'escalate' | 'return' | 'record', attempt: number | null = null): Promise<StepFailure | null> {
    const { task, run } = ctx;
    for (const [index, step] of steps.entries()) {
      if (onFailure !== 'record' && (await this.deps.boundary?.(task))) {
        ctx.halted = true;
        return null;
      }
      if (ctx.halted) return null;
      const failed = step.parallel ? await this.runGroup(ctx, step, firstPosition + index, attempt) : await this.runStep(ctx, step, firstPosition + index, attempt);
      if (failed === null) continue;
      if (failed.outcome === 'conflict') for (const { dir } of this.checkouts(task)) await Git.abortRebase(dir);
      if (onFailure === 'record') continue;
      const tail = failed.output.length > ESCALATION_OUTPUT_CHARS ? failed.output.slice(-ESCALATION_OUTPUT_CHARS) : failed.output;
      const reason = `workflow step ${failed.stepId} ${failed.outcome}: ${failed.summary}`;
      const flag = failed.configFailure ? { configFailure: true as const } : {};
      if (onFailure === 'return' && failed.outcome !== 'conflict' && !failed.configFailure) return { outcome: failed.outcome, reason, output: tail, ...flag };
      await this.deps.escalate(task, run, `${reason}${tail ? `\n${tail}` : ''}`);
      return { outcome: failed.outcome, reason, output: tail, ...flag };
    }
    return null;
  }

  private async runStep(ctx: RunContext<S>, step: WorkflowStepDefinition, position: number, attempt: number | null, groupCondition?: string): Promise<FailedStep | null> {
    const { task, run, ref, latest, stepsContext } = ctx;
    const prior = latest.get(step.id)?.outcome;
    if (prior === 'pass' || prior === 'skipped') return null;
    const action = step.run !== undefined ? 'run' : step.uses!;
    const row = await this.deps.stepRuns.start({ ...stepRunOwner(task), workflowRef: ref, stepId: step.id, position, action, attempt, attemptId: run.id });
    this.deps.onStepChanged?.(stepRunOwner(task));
    const result = await this.runUntilSettled(ctx, step, row.id, attempt, groupCondition);
    if (result === null) return null;
    const outputs: WorkflowStepOutputs = { stdout: result.stdout, exitCode: result.exitCode, ...result.outputs };
    await this.deps.stepRuns.finish(row.id, { outcome: result.outcome, outputs, summary: result.summary });
    stepsContext[step.id] = { outcome: result.outcome, outputs: outputs as unknown as Value };
    this.deps.onStepChanged?.(stepRunOwner(task));
    return result.outcome === 'pass' || result.outcome === 'skipped' ? null : { stepId: step.id, ...result };
  }

  private async runUntilSettled(ctx: RunContext<S>, step: WorkflowStepDefinition, stepRunId: number, attempt: number | null, groupCondition?: string): Promise<StepResult | null> {
    const mask = maskerFor(ctx.secrets);
    let losses = 0;
    for (;;) {
      const attempted = await this.attemptStep(ctx, step, stepRunId, attempt, groupCondition);
      const settled = await this.settleAttempt(ctx, attempted, mask);
      if (settled === null) return null;
      if (!settled.lost) return settled.result;
      losses++;
      if (losses > MAX_POD_LOSS_RETRIES) {
        return { ...settled.result, outcome: 'inconclusive', summary: 'the pod was lost twice during this step: permanent infrastructure failure', configFailure: true };
      }
      try {
        if (!attempted.ownPod) await this.replaceWorkflowPod(ctx);
      } catch (error) {
        return { ...inconclusiveStep(`the pod was lost and could not be replaced: ${errorMessage(error)}`, mask), configFailure: true };
      }
    }
  }

  private async attemptStep(ctx: RunContext<S>, step: WorkflowStepDefinition, stepRunId: number, attempt: number | null, groupCondition?: string): Promise<AttemptedStep> {
    let placed: PlacedPod<S> | undefined;
    try {
      const falsy = [groupCondition, step.if].find((condition) => condition !== undefined && !evaluateCondition(condition, ctx.context));
      if (falsy !== undefined) {
        return { result: { outcome: 'skipped', summary: `if: ${falsy.trim()} was false`, stdout: '', exitCode: null, output: '' }, pod: undefined, ownPod: undefined };
      }
      const [resolved, env] = resolveStep(step, ctx.context);
      placed = await this.placeStepPod(ctx, resolved);
      const result = await this.dispatchStep(placed.stepCtx, resolved, env, stepRunId, attempt, placed.pod);
      return { result, pod: placed.pod, ownPod: placed.ownPod };
    } catch (error) {
      return { result: inconclusiveStep(errorMessage(error), maskerFor(ctx.secrets)), pod: placed?.pod, ownPod: placed?.ownPod };
    }
  }

  private async placeStepPod(ctx: RunContext<S>, resolved: WorkflowStepDefinition): Promise<PlacedPod<S>> {
    if (ctx.mixed) {
      await this.relocate(ctx, resolved);
      return { pod: this.podFor(ctx, resolved), ownPod: undefined, stepCtx: ctx };
    }
    if (!this.opensOwnPod(resolved)) return { pod: this.podFor(ctx, resolved), ownPod: undefined, stepCtx: ctx };
    if (!this.deps.pods) throw new Error(`step runs_on ${resolved.runs_on} needs a Kubernetes Execution Target, which this engine cannot start`);
    const ownPod = await this.deps.pods.open(ctx.task, { runsOn: resolved.runs_on!, image: resolved.image, source: 'workflow' });
    ctx.secrets.push(...ownPod.credentialValues);
    return { pod: ownPod, ownPod, stepCtx: { ...ctx, podTarget: resolved.runs_on!, agentState: {}, coldPod: true } };
  }

  private async dispatchStep(ctx: RunContext<S>, resolved: WorkflowStepDefinition, env: Record<string, string>, stepRunId: number, attempt: number | null, pod: PodSession | undefined): Promise<StepResult> {
    switch (resolved.uses) {
      case 'agent':
        return this.executeAgent(ctx, resolved, stepRunId, attempt, pod);
      case 'critic':
        return this.executeCritic(ctx, resolved, stepRunId, attempt, pod);
      case 'open-pr':
        return this.openPullRequests(ctx);
      case 'post-merge-check':
        return this.postMergeCheck(ctx, resolved, env);
      case 'merge':
      case 'artifact':
        return this.executeBranchAction(ctx, resolved.uses);
      default:
        return this.execute(ctx, resolved, env, { pass: attempt, stepId: resolved.id, stepRunId }, pod);
    }
  }

  private async settleAttempt(ctx: RunContext<S>, attempted: AttemptedStep, mask: (text: string) => string): Promise<{ result: StepResult; lost: boolean } | null> {
    const { pod, ownPod } = attempted;
    let result = attempted.result;
    try {
      if (result.halt) {
        ctx.halted = true;
        return null;
      }
      if (pod && result.outcome !== 'skipped') result = await this.checkpointed(ctx, pod, result, mask);
      if (!pod && ctx.mixed && ctx.location === LOCAL_TARGET && result.outcome !== 'skipped') await this.recordLocalDiff(ctx);
      const lost = pod !== undefined && result.outcome !== 'pass' && result.outcome !== 'skipped' && (await pod.isLost());
      if (!lost && ownPod && ctx.pod && result.outcome !== 'skipped') result = await this.resyncWorkflowPod(ctx.pod, result, mask);
      return { result, lost };
    } finally {
      await ownPod?.dispose();
    }
  }

  private async replaceWorkflowPod(ctx: RunContext<S>): Promise<void> {
    const target = ctx.podTarget;
    await ctx.pod?.dispose();
    delete ctx.pod;
    delete ctx.podTarget;
    delete ctx.agentState.session;
    this.warmSessions.delete(stepRunOwnerKey(stepRunOwner(ctx.task)));
    if (target !== undefined) await this.openPod(ctx, target);
  }

  private opensOwnPod(step: WorkflowStepDefinition): boolean {
    return step.runs_on !== undefined && step.runs_on !== LOCAL_TARGET && stepRunsInWorkspace(step);
  }

  private podFor(ctx: RunContext<S>, step: WorkflowStepDefinition): PodSession | undefined {
    if (!ctx.pod) return undefined;
    return stepRunsInWorkspace(step) && (step.runs_on === undefined || (ctx.mixed && step.runs_on === ctx.podTarget)) ? ctx.pod : undefined;
  }

  private async resyncWorkflowPod(workflowPod: PodSession, result: StepResult, mask: (text: string) => string): Promise<StepResult> {
    let failure: string | null;
    try {
      failure = await workflowPod.sync();
    } catch (error) {
      failure = errorMessage(error);
    }
    if (failure === null || result.outcome !== 'pass') return result;
    return { ...result, outcome: 'inconclusive', summary: mask(`workflow pod could not pick up the step's checkpoint: ${failure}`) };
  }

  private async checkpointed(ctx: RunContext<S>, pod: PodSession, result: StepResult, mask: (text: string) => string): Promise<StepResult> {
    let checkpoint: StepCheckpoint;
    try {
      checkpoint = await pod.checkpoint();
    } catch (error) {
      checkpoint = { branch: '', sha: null, forced: false, unchanged: false, error: errorMessage(error) };
    }
    if (pushedCommits(checkpoint)) await this.followCheckpoint(ctx);
    const recorded = maskedCheckpoint(checkpoint, mask);
    const outputs = { ...result.outputs, checkpoint: recorded };
    const failure = checkpointFailure(recorded);
    if (failure === null || result.outcome !== 'pass') return { ...result, outputs };
    return { ...result, outcome: 'inconclusive', summary: `checkpoint push failed: ${failure}`, outputs };
  }

  private async runGroup(ctx: RunContext<S>, group: WorkflowStepDefinition, position: number, attempt: number | null): Promise<FailedStep | null> {
    const failures = (await Promise.all((group.parallel ?? []).map((step) => this.runStep(ctx, step, position, attempt, group.if)))).filter((failure): failure is FailedStep => failure !== null);
    if (failures.length === 0) return null;
    const rank: WorkflowStepOutcome[] = ['conflict', 'fail', 'inconclusive'];
    const outcome = rank.find((candidate) => failures.some((f) => f.outcome === candidate))!;
    return {
      stepId: group.id,
      outcome,
      summary: failures.map((f) => `${f.stepId} ${f.outcome}: ${f.summary}`).join('; '),
      stdout: '',
      exitCode: null,
      output: failures.map((f) => f.output).filter((text) => text !== '').join('\n'),
      ...(failures.some((f) => f.configFailure) ? { configFailure: true as const } : {}),
    };
  }

  private async executeCritic(ctx: RunContext<S>, step: WorkflowStepDefinition, stepRunId: number, pass: number | null, pod?: PodSession): Promise<StepResult> {
    const { task, context } = ctx;
    const mask = maskerFor(ctx.secrets);
    try {
      const options = criticStepWith(step.with);
      if (!options) return inconclusiveStep('invalid critic step options: a critic needs its own prompt and either an option or a harness and model', mask);
      const { agent } = this.deps;
      const routed = await this.stepRoute(ctx, step, options.option, pod, async () => resolveRoute(agent.getConfig(), options.harness!, options.model!, null));
      if ('failure' in routed) return routed.failure;
      const { route } = routed;
      const cwd = pod ? pod.repoDir : this.deps.cwdFor(task);
      const repos = this.checkouts(task, pod);
      const prompt = buildWorkflowCriticPrompt(await this.renderPrompt(options.prompt, await this.promptFields(task, context, route, cwd), context), agent.prompts(), await repoRevisions(await this.basedCheckouts(ctx, pod), pod));
      await this.recordStepPrompt(ctx, stepRunId, route, prompt);
      const before = await markRepos(repos, pod);
      const dirtyBefore = await dirtyRepos(repos, pod);
      const recordUsage = async (usage: Record<string, unknown> | undefined): Promise<void> => {
        if (usage) await this.deps.stepRuns.setUsage(stepRunId, usageFromAcp(usage, route.model));
      };
      const result = await this.driveCritic({ ctx, step, stepRunId, pass, pod, route, cwd }, prompt).catch(async (error: unknown) => {
        if (error instanceof AcpTurnFailedError) await recordUsage(error.result.usage);
        throw error;
      });
      await recordUsage(result.usage);
      const output = mask(result.output);
      const moved = movedRepos(before, await markRepos(repos, pod));
      const dirtied = (await dirtyRepos(repos, pod)).filter((path) => !dirtyBefore.includes(path));
      if (moved.length > 0 || dirtied.length > 0) return { outcome: 'fail', summary: CRITIC_CHANGED_THE_WORK, stdout: output, exitCode: null, output, outputs: { verdict: 'fail', reason: CRITIC_CHANGED_THE_WORK } };
      return criticVerdict(result.output, output, mask);
    } catch (error) {
      return inconclusiveStep(errorMessage(error), mask);
    }
  }

  private checkouts(task: S, pod?: PodSession): RepoCheckout[] {
    const recorded = this.recordedCheckouts(task, pod);
    return recorded.length > 0 ? recorded : [{ path: HOME_REPO_PATH, dir: pod ? pod.repoDir : this.deps.cwdFor(task) }];
  }

  private recordedCheckouts(task: S, pod?: PodSession): RecordedCheckout[] {
    const cwd = pod ? pod.repoDir : this.deps.cwdFor(task);
    return (task.repos ?? []).map((repo) => ({ ...repo, dir: join(cwd, repo.path) }));
  }

  private async basedCheckouts({ task, usesPods }: RunContext<S>, pod?: PodSession): Promise<RecordedCheckout[]> {
    const recorded = this.recordedCheckouts(task, pod);
    if (pod || recorded.length <= 1 || this.deps.cwdFor(task) === task.workingDir) return recorded;
    const based: RecordedCheckout[] = [];
    for (const { dir, ...repo } of recorded) based.push({ ...(await this.worktreeFork(task, repo, dir, usesPods)), dir });
    return based;
  }

  private async worktreeBaseBranch(task: S, repo: TaskRepo): Promise<string> {
    if (repo.path === HOME_REPO_PATH) return this.deps.baseBranchFor(task);
    if (repo.baseBranch === null) throw new Error(`Child Repo ${repo.path} has no recorded base branch`);
    return repo.baseBranch;
  }

  /** A rebase moves the fork point past the recorded base, so it is read from the worktree. */
  private async worktreeFork(task: S, repo: TaskRepo, dir: string, usesPods: boolean): Promise<TaskRepo> {
    const baseBranch = await this.worktreeBaseBranch(task, repo);
    return { path: repo.path, baseBranch, baseOid: await Git.forkPoint(dir, 'HEAD', await baseRefs(dir, baseBranch, usesPods)) };
  }

  private async changedChildRepos(ctx: RunContext<S>, branch: string): Promise<{ path: string; baseBranch: string }[]> {
    const { task } = ctx;
    const cwd = this.deps.cwdFor(task);
    const changed: { path: string; baseBranch: string }[] = [];
    if (cwd === task.workingDir) return changed;
    for (const repo of task.repos ?? []) {
      if (repo.path === HOME_REPO_PATH) continue;
      const baseBranch = await this.worktreeBaseBranch(task, repo);
      const dir = join(cwd, repo.path);
      const commits = await Git.commitCount(dir, 'HEAD', branch, '--not', ...(await baseRefs(dir, baseBranch, ctx.usesPods)));
      if (commits > 0) changed.push({ path: repo.path, baseBranch });
    }
    return changed;
  }

  private async childReposWithCommitsOffBranch(task: S, branch: string): Promise<string[]> {
    const cwd = this.deps.cwdFor(task);
    const stray: string[] = [];
    if (cwd === task.workingDir) return stray;
    await forEachYielding(task.repos ?? [], async (repo) => {
      const { path } = repo;
      if (path === HOME_REPO_PATH) return;
      const dir = join(cwd, path);
      const cloneIsGone = !existsSync(join(task.workingDir, path, '.git'));
      if (cloneIsGone) return;
      assertOwnRepo(path, dir);
      const baseBranch = await this.worktreeBaseBranch(task, repo);
      if ((await namingChildRepo(path, () => Git.commitCount(dir, 'HEAD', '--not', branch, baseBranch))) > 0) stray.push(path);
    });
    return stray;
  }

  private async stepRoute(ctx: RunContext<S>, step: WorkflowStepDefinition, option: string | undefined, pod: PodSession | undefined, otherwise: () => Promise<ResolvedRoute>): Promise<{ route: OkRoute } | { failure: StepResult }> {
    const mask = maskerFor(ctx.secrets);
    let route: ResolvedRoute;
    if (option === undefined) {
      route = await otherwise();
    } else {
      const picked = await this.optionRoute(ctx.task, option, step.id);
      if ('failure' in picked) return { failure: { ...picked.failure, summary: mask(picked.failure.summary) } };
      route = picked.route;
    }
    if (!route.ok) return { failure: inconclusiveStep(route.reason, mask) };
    const missing = this.podRefusal(pod, ctx.podTarget, route.harness);
    return missing ? { failure: missing } : { route };
  }

  private async recordStepPrompt(ctx: RunContext<S>, stepRunId: number, route: OkRoute, prompt: string): Promise<void> {
    await this.deps.stepRuns.setResolvedPrompt(stepRunId, maskerFor(ctx.secrets)(prompt));
    this.deps.onStepChanged?.(stepRunOwner(ctx.task));
    await this.deps.stepRuns.setSession(stepRunId, { harness: route.harness, model: route.model });
  }

  private async driveCritic(site: AgentSite<S>, prompt: string): Promise<CriticDriveResult> {
    const { ctx, step, stepRunId, pass, pod, route, cwd } = site;
    const { task } = ctx;
    const { agent } = this.deps;
    const transcript = pod ? this.deps.podTranscripts?.begin({ pod, task, run: ctx.run, harnessId: route.harness, model: route.model, cwd, kind: 'critic', stepId: step.id, stepRunId, pass }) : undefined;
    try {
      return await agent.drive.run({
        harness: route.config,
        harnessId: route.harness,
        model: route.model,
        cwd,
        prompt,
        timeoutMs: agent.criticTimeoutMs ?? DEFAULT_CRITIC_TIMEOUT_MS,
        readOnly: true,
        ...(pod ? { pod } : {}),
        onSessionCreated: transcript?.onSessionCreated ?? (async (harnessSessionId, initialize) => {
          const sessionRowId = await this.deps.recordSession?.(task, { harness: route.config, harnessId: route.harness, model: route.model, cwd, harnessSessionId, initialize });
          if (sessionRowId != null) await this.deps.stepRuns.setSession(stepRunId, { sessionRowId });
        }),
      });
    } finally {
      await transcript?.finish();
    }
  }

  private async renderPrompt(text: string, fields: Record<string, string | number>, context: ExpressionContext): Promise<string> {
    const spans = findInterpolations(text);
    if (spans.length === 1 && spans[0]!.start === text.search(/\S/) && text.trimEnd().length === spans[0]!.end) {
      const picked = interpolate(text, context).trim();
      if (PROMPT_CODE_PATTERN.test(picked)) return renderAgentPrompt(await this.deps.agent.resolvePrompt(picked), fields, context);
    }
    return renderAgentPrompt(await this.deps.agent.resolvePrompt(text), fields, context);
  }

  private podRefusal(pod: PodSession | undefined, target: string | undefined, harness: string): StepResult | undefined {
    if (!pod) return undefined;
    const refuse = (summary: string): StepResult => ({ outcome: 'inconclusive', summary, stdout: '', exitCode: null, output: '', configFailure: true });
    if (isHarnessId(harness) && !isPodHarness(harness)) {
      return refuse(`Target ${target} cannot run Harness ${harnessLabel(harness)}: it is not supported on Kubernetes Execution Targets yet. Change the Step's Harness, or run the Step on local. Harmonic never falls back to local.`);
    }
    const required = isPodHarness(harness) ? HARNESS_CREDENTIALS[harness] : undefined;
    if (!required || pod.hasCredential(required.envName)) return undefined;
    return refuse(`Target ${target} has no credential for Harness ${harnessLabel(harness)}. Add one in Execution Targets \u203a ${target} \u203a Credentials, or change the Step's Harness. Harmonic never falls back to local.`);
  }

  private async promptFields(task: S, context: ExpressionContext, route: { harness: string; model: string }, workingDir: string = this.deps.cwdFor(task)): Promise<Record<string, string | number>> {
    const attempt = context.attempt as { number: number; failureReason: string };
    const healing = attempt.number > 1;
    const heal = healing ? { reason: attempt.failureReason, output: this.healOutput.get(stepRunOwnerKey(stepRunOwner(task))) ?? '' } : { reason: '', output: '' };
    const shaped = healing && this.deps.agent.healFields ? this.deps.agent.healFields(task, heal) : heal;
    return {
      ...(await this.deps.agent.promptFields(task)),
      prompt: task.prompt,
      id: task.id ?? task.epicRef ?? '',
      workingDir,
      harness: route.harness,
      model: route.model,
      feedback: appendFeedback('', task.feedback),
      attempt: attempt.number - 1,
      reason: shaped.reason,
      output: shaped.output,
    };
  }

  private async rebase(task: S, mask: (text: string) => string): Promise<StepResult> {
    const cwd = this.deps.cwdFor(task);
    if (cwd === task.workingDir) return { outcome: 'pass', summary: 'the Ticket works in place', stdout: '', exitCode: null, output: '' };
    const repos: TaskRepo[] = task.repos ?? [{ path: HOME_REPO_PATH, baseBranch: null, baseOid: null }];
    return rebaseStep(await this.rebaseRepos(task, cwd, repos), repos.length > 1, mask);
  }

  private async rebaseRepos(task: S, cwd: string, repos: readonly TaskRepo[]): Promise<ReposRebase> {
    const rebased: RebasedRepo[] = [];
    for (const repo of repos) {
      const { path } = repo;
      const dir = join(cwd, path);
      const baseSha = await Git.revParse(join(task.workingDir, path), await this.worktreeBaseBranch(task, repo));
      const result = await Git.rebaseOnto(dir, baseSha);
      if (!result.ok) return { ok: false, rebased, path, conflict: result.conflict, detail: result.detail, baseSha, conflictedFiles: result.conflict ? await Git.conflictedFiles(dir) : [] };
      rebased.push({ path, baseSha });
    }
    return { ok: true, rebased };
  }

  private async runInPod(pod: PodSession, step: WorkflowStepDefinition, env: Record<string, string>, mask: (text: string) => string): Promise<StepResult> {
    const result = await pod.run(step.run!, env, this.deps.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_SECONDS * 1000);
    const output = result.stdout + result.stderr;
    const verdict = exitCodeToVerdict({ code: result.code, signal: null, timedOut: result.timedOut, output, stdout: result.stdout });
    return { outcome: verdict.verdict, summary: mask(verdict.summary), stdout: mask(result.stdout), exitCode: result.code, output: mask(output) };
  }

  private async executeBranchAction(ctx: RunContext<S>, action: 'merge' | 'artifact'): Promise<StepResult> {
    const { task, run } = ctx;
    const done = (outcome: WorkflowStepOutcome, summary: string, outputs?: Partial<WorkflowStepOutputs>): StepResult => ({
      outcome,
      summary,
      stdout: '',
      exitCode: null,
      output: '',
      ...(outputs ? { outputs } : {}),
    });
    if (run.branch == null || run.baseBranch == null) {
      const inPlace = this.deps.cwdFor(task) === task.workingDir;
      return inPlace ? done('pass', 'the Ticket works in place') : done('inconclusive', 'the Ticket has no branch');
    }
    if (action === 'artifact') return done('pass', `kept branch ${run.branch} as an artifact`, { branch: run.branch });
    if (this.podsHoldWork(ctx)) await this.pullRepos(task);
    const stray = await this.childReposWithCommitsOffBranch(task, run.branch);
    if (stray.length > 0) return done('fail', strayCommits(stray, run.branch));
    if (!this.deps.mergeBranch) return done('inconclusive', 'merge is not available');
    const merged = await this.deps.mergeBranch(task, run);
    if (merged.ok) {
      const { resolved } = merged;
      const via = resolved ? ` after ${resolved.turns} conflict resolve ${resolved.turns === 1 ? 'turn' : 'turns'}` : '';
      const into = merged.repos ? merged.repos.map(({ path, baseBranch }) => `${baseBranch} in ${path === HOME_REPO_PATH ? 'the Home Repo' : path}`).join(', ') : run.baseBranch;
      if (into === '') return done('pass', `no repo has commits on ${run.branch} to merge`, { branch: run.branch });
      return done('pass', `merged ${run.branch} into ${into}${via}`, { branch: run.branch, ...(resolved ? { conflictedFiles: resolved.files } : {}) });
    }
    return done(merged.reason === 'conflict' ? 'conflict' : 'fail', merged.detail, merged.conflictedFiles ? { conflictedFiles: merged.conflictedFiles } : undefined);
  }

  private async openPullRequests(ctx: RunContext<S>): Promise<StepResult> {
    const { task, run } = ctx;
    const mask = maskerFor(ctx.secrets);
    const { branch, baseBranch } = run;
    try {
      if (branch == null || baseBranch == null) return inconclusiveStep('the Ticket has no branch', mask);
      if (!this.deps.openPullRequests) return inconclusiveStep('open-pr is not available', mask);
      const cwd = this.deps.cwdFor(task);
      if (this.podsHoldWork(ctx)) await this.pullRepos(task);
      const stray = await this.childReposWithCommitsOffBranch(task, branch);
      if (stray.length > 0) return { ...inconclusiveStep(strayCommits(stray, branch), mask), outcome: 'fail' };
      const children = await this.changedChildRepos(ctx, branch);
      const pushed = ctx.usesPods;
      const homeChanged = children.length === 0 || (await Git.commitCount(cwd, branch, '--not', ...(await baseRefs(cwd, baseBranch, ctx.usesPods)))) > 0;
      const repos = [...(homeChanged ? [{ path: HOME_REPO_PATH, baseBranch, pushed }] : []), ...children.map((child) => ({ path: child.path, baseBranch: child.baseBranch, pushed }))];
      return pullRequestsStep(await this.deps.openPullRequests(task, run, repos), (task.repos ?? []).length > 1, mask);
    } catch (error) {
      return inconclusiveStep(errorMessage(error), mask);
    }
  }

  private async optionRoute(task: S, code: string, stepId: string): Promise<{ route: ResolvedRoute } | { failure: StepResult }> {
    const resolved = await this.deps.agent.resolveOption(task, code);
    if (resolved.kind === 'miss') {
      return { failure: { outcome: 'inconclusive', summary: `step ${stepId} names model option '${code}', which is ${resolved.reason} for this Ticket; the step does not fall back to another route`, stdout: '', exitCode: null, output: '', configFailure: true } };
    }
    return { route: resolveRoute(this.deps.agent.getConfig(), resolved.option.harness, resolved.option.model, null) };
  }

  private async executeAgent(ctx: RunContext<S>, step: WorkflowStepDefinition, stepRunId: number, pass: number | null, pod?: PodSession): Promise<StepResult> {
    const { task, context } = ctx;
    const mask = maskerFor(ctx.secrets);
    try {
      const options = agentStepWith(step.with);
      if (!options) return inconclusiveStep('invalid agent step options', mask);
      const routed = await this.stepRoute(ctx, step, options.option, pod, () => this.implicitAgentRoute(ctx, options));
      if ('failure' in routed) return routed.failure;
      const { route } = routed;
      const cwd = pod ? pod.repoDir : this.deps.cwdFor(task);
      const fields = await this.promptFields(task, context, route, cwd);
      const opening = options.prompt === undefined ? await this.deps.agent.resolvePrompt(task.prompt) : await this.renderPrompt(options.prompt, fields, context);
      const prompt = withChildRepos(opening, this.deps.agent.prompts(), await this.basedCheckouts(ctx, pod));
      await this.recordStepPrompt(ctx, stepRunId, route, prompt);
      return await this.driveAgentTurns({ ctx, step, stepRunId, pass, pod, route, cwd }, options, fields, prompt);
    } catch (error) {
      return inconclusiveStep(errorMessage(error), mask);
    }
  }

  private async implicitAgentRoute(ctx: RunContext<S>, options: NonNullable<ReturnType<typeof agentStepWith>>): Promise<ResolvedRoute> {
    const { agent } = this.deps;
    const state = ctx.agentState;
    if (options.harness === undefined && options.model === undefined) {
      state.route ??= agent.route(ctx.task);
      return state.route;
    }
    const needsRoute = options.harness === undefined || options.model === undefined;
    const implicit = needsRoute ? await (state.route ??= agent.route(ctx.task)) : undefined;
    if (implicit && !implicit.ok) return implicit;
    const harness = options.harness ?? implicit!.harness;
    const model = options.model ?? (implicit && options.harness === undefined ? implicit.model : harnessConfig(agent.getConfig(), harness)?.defaultModel ?? '');
    return resolveRoute(agent.getConfig(), harness, model, null);
  }

  private async driveAgentTurns(site: AgentSite<S>, options: NonNullable<ReturnType<typeof agentStepWith>>, fields: Record<string, string | number>, prompt: string): Promise<StepResult> {
    const { ctx, step, stepRunId, pass, pod, route, cwd } = site;
    const { task, run, agentState: state, context } = ctx;
    const repos = this.checkouts(task, pod);
    const mask = maskerFor(ctx.secrets);
    const { agent } = this.deps;
    const key = `${route.harness}\u0000${route.model}`;
    let output = '';
    let text = prompt;
    const nudges = options.continueAttempts ?? 0;
    const transcript = pod ? this.deps.podTranscripts?.begin({ pod, task, run, harnessId: route.harness, model: route.model, cwd, kind: 'agent', stepId: step.id, stepRunId, pass }) : undefined;
    const request = {
      harness: route.config,
      harnessId: route.harness,
      model: route.model,
      cwd,
      timeoutMs: agent.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS,
      task,
      run,
      stepRunId,
      stepId: step.id,
      pass,
      ...(pod ? { pod } : {}),
      ...(transcript ? { onSessionCreated: transcript.onSessionCreated } : {}),
    };
    try {
      for (let turn = 0; ; turn++) {
        const result = await agent.drive.run({ ...request, prompt: text, ...(state.session?.key === key ? { continueSessionId: state.session.id } : {}) });
        if (result.sessionId) {
          state.session = { key, id: result.sessionId };
          if (!ctx.coldPod) this.warmSessions.set(stepRunOwnerKey(stepRunOwner(task)), state.session);
        }
        if (result.halt) return { outcome: 'inconclusive', summary: `agent turn ${result.halt}`, stdout: '', exitCode: null, output: '', halt: true };
        if (result.escalate !== undefined) return { ...inconclusiveStep(result.escalate, mask), configFailure: true };
        output += result.output;
        const dirty = await dirtyRepos(repos, pod, () => false);
        if (dirty.length === 0) break;
        if (turn >= nudges) return { outcome: 'fail', summary: namingChildRepos(UNCOMMITTED_AFTER_AGENT, dirty), stdout: mask(output), exitCode: null, output: mask(output) };
        text = namingDirtyRepos(options.continuePrompt === undefined ? DEFAULT_CONTINUE_PROMPT : await this.renderPrompt(options.continuePrompt, fields, context), dirty);
      }
    } finally {
      await transcript?.finish();
    }
    return { outcome: 'pass', summary: `agent turn finished on ${harnessLabel(route.harness)} · ${route.model}`, stdout: mask(output), exitCode: null, output: mask(output) };
  }

  private async postMergeCheck(ctx: RunContext<S>, step: WorkflowStepDefinition, env: Record<string, string>): Promise<StepResult> {
    const { task, run } = ctx;
    const mask = maskerFor(ctx.secrets);
    const script = step.with?.run;
    if (typeof script !== 'string' || script === '') return { outcome: 'pass', summary: 'no post-merge commands configured', stdout: '', exitCode: null, output: '' };
    const { bases, changed } = await this.mergedRepos(ctx, run.baseBranch ?? (await this.deps.baseBranchFor(task)));
    const command: VerificationCommand = { id: step.id, command: 'sh', args: ['-c', script], env: { ...env, ...changedReposEnv(changed) }, timeoutSeconds: DEFAULT_RUN_TIMEOUT_SECONDS };
    const result = await withBaseCheckout(bases, (checkout) => this.deps.spawn.run({ command, cwd: checkout, timeoutMs: this.deps.runTimeoutMs ?? command.timeoutSeconds * 1000, outputCap: OUTPUT_CHAR_CAP }));
    const verdict = exitCodeToVerdict(result);
    return { outcome: verdict.verdict, summary: mask(verdict.summary), stdout: mask(result.stdout), exitCode: result.code, output: mask(result.output) };
  }

  private async mergedRepos(ctx: RunContext<S>, homeBranch: string): Promise<{ bases: BaseCheckout; changed: string[] }> {
    const { task, run, usesPods } = ctx;
    const homeDir = task.workingDir;
    if (usesPods && run.branch != null) {
      // A pod's work merges on the remote, so the local branches never move.
      const homeBase = await Git.fetchRemoteBranch(homeDir, 'origin', homeBranch);
      const tip = await Git.fetchRemoteBranch(homeDir, 'origin', run.branch);
      const changed = (await branchChanged(homeDir, [homeBase], tip)) ? [HOME_REPO_PATH] : [];
      const children: { path: string; base: string }[] = [];
      for (const repo of task.repos ?? []) {
        const { path } = repo;
        if (path === HOME_REPO_PATH) continue;
        const dir = join(homeDir, path);
        assertOwnRepo(path, dir);
        await namingChildRepo(path, async () => {
          const base = await Git.fetchRemoteBranch(dir, 'origin', await this.worktreeBaseBranch(task, repo));
          children.push({ path, base });
          const pushed = await Git.remoteBranchTip(dir, 'origin', run.branch!);
          if (pushed !== null && (await branchChanged(dir, [base], await Git.fetchRemoteBranch(dir, 'origin', run.branch!)))) changed.push(path);
        });
      }
      return { bases: { homeDir, homeBase, children }, changed };
    }
    const children: { path: string; base: string }[] = [];
    await forEachYielding(task.repos ?? [], async (repo) => {
      if (repo.path === HOME_REPO_PATH) return;
      const base = await this.worktreeBaseBranch(task, repo);
      const neverHadACommit = repo.baseOid === null && !(await Git.branchExists(join(homeDir, repo.path), base));
      if (!neverHadACommit) children.push({ path: repo.path, base });
    });
    const bases = { homeDir, homeBase: homeBranch, children };
    const { branch } = run;
    if (branch == null) return { bases, changed: await this.changedRepos(ctx) };
    const changed = await changedAmong([{ path: HOME_REPO_PATH, base: homeBranch }, ...children].map((repo) => ({ ...repo, dir: join(homeDir, repo.path) })), ({ dir, base }) => branchChanged(dir, [base], branch));
    return { bases, changed };
  }

  private async changedRepos({ task, usesPods }: RunContext<S>, pod?: PodSession): Promise<string[]> {
    if (pod) return (await pod.repoStates()).filter(({ baseOid, headOid, dirty }) => dirty || headOid !== baseOid).map(({ path }) => path);
    const recorded = this.recordedCheckouts(task);
    if (this.deps.cwdFor(task) === task.workingDir && recorded.length > 0) return changedAmong(recorded, ({ dir, baseOid }) => changedSince(dir, baseOid));
    const repos: RecordedCheckout[] = recorded.length > 0 ? recorded : [{ path: HOME_REPO_PATH, baseBranch: null, baseOid: null, dir: this.deps.cwdFor(task) }];
    return changedAmong(repos, async (repo) => (await branchChanged(repo.dir, await baseRefs(repo.dir, await this.worktreeBaseBranch(task, repo), usesPods), 'HEAD')) || (await Git.isDirty(repo.dir)));
  }

  private async cleanup(task: S, run: AttemptRow): Promise<StepResult> {
    const done = (outcome: WorkflowStepOutcome, summary: string): StepResult => ({ outcome, summary, stdout: '', exitCode: null, output: '' });
    const worktree = this.deps.cwdFor(task);
    if (worktree === task.workingDir) return done('pass', 'the Ticket has no worktree to retire');
    let removed: boolean;
    const kept: string[] = [];
    try {
      removed = await retireTaskWorktree(task.workingDir, worktree, run.branch, async () => true, { unmergedBranches: 'keep', onBranchKept: (path) => kept.push(path === HOME_REPO_PATH ? 'the Home Repo' : path) });
    } catch (error) {
      if (error instanceof WorktreeKeptError) return done('pass', error.message);
      throw error;
    }
    return done('pass', removed ? `retired ${worktree}${run.branch && !kept.includes('the Home Repo') ? ` and branch ${run.branch}` : ''}${kept.length > 0 ? `; kept the branch in ${kept.join(', ')}, which has unmerged commits` : ''}` : 'nothing to retire');
  }

  private async trackerAction(task: S, step: WorkflowStepDefinition): Promise<StepResult> {
    const done = (outcome: WorkflowStepOutcome, summary: string): StepResult => ({ outcome, summary, stdout: '', exitCode: null, output: '' });
    const text = typeof step.with?.body === 'string' ? step.with.body : '';
    if (step.uses === 'comment') {
      if (text === '') return done('inconclusive', 'comment needs with.body');
      if (!this.deps.commentOnTicket) return done('inconclusive', 'comment is not available');
      return (await this.deps.commentOnTicket(task, text)) ? done('pass', 'commented on the ticket') : done('inconclusive', 'the ticket could not be commented on: no tracker ticket or the tracker cannot comment');
    }
    if (!this.deps.closeTicket) return done('inconclusive', 'close-ticket is not available');
    if (task.trackerRef == null) return done('pass', 'the Task has no tracker ticket to close');
    const closed = await this.deps.closeTicket(task, text === '' ? undefined : text).catch(() => false);
    if (closed) return done('pass', 'closed the ticket');
    await this.deps.markTicketClosePending?.(task);
    return done('pass', 'the tracker refused to close the ticket; the close will be retried');
  }

  private async runGuarded(task: S, run: AttemptRow, command: VerificationCommand, ref: StepRunArchiveRef, mask: (text: string) => string): Promise<StepResult> {
    const cwd = this.deps.cwdFor(task);
    const outputLog = await this.deps.stepOutputLog?.(task, run, ref);
    const repos = this.checkouts(task);
    const before = await markRepos(repos);
    const result = await this.deps.spawn.run({
      command,
      cwd: command.cwd ? join(cwd, command.cwd) : cwd,
      timeoutMs: this.deps.runTimeoutMs ?? command.timeoutSeconds * 1000,
      outputCap: OUTPUT_CHAR_CAP,
      ...(outputLog ? { outputLogPath: outputLog.path } : {}),
    });
    const moved = movedRepos(before, await markRepos(repos));
    const verdict = exitCodeToVerdict(result);
    return {
      outcome: moved.length > 0 ? 'fail' : verdict.verdict,
      summary: moved.length > 0 ? namingChildRepos(ONLY_THE_AGENT_COMMITS, moved) : mask(verdict.summary),
      stdout: mask(result.stdout),
      exitCode: result.code,
      output: mask(result.output),
    };
  }

  private async execute(ctx: RunContext<S>, step: WorkflowStepDefinition, env: Record<string, string>, ref: StepRunArchiveRef, pod?: PodSession): Promise<StepResult> {
    const { task, run } = ctx;
    const mask = maskerFor(ctx.secrets);
    try {
      if (step.uses === 'rebase') {
        await this.deps.syncBases?.(task);
        return pod ? rebaseStep(await pod.rebase(), (task.repos ?? []).length > 1, mask) : await this.rebase(task, mask);
      }
      if (step.uses === 'verify') return { outcome: 'pass', summary: 'no verification commands configured', stdout: '', exitCode: null, output: '' };
      if (step.uses === 'cleanup') return await this.cleanup(task, run);
      if (step.uses === 'comment' || step.uses === 'close-ticket') return await this.trackerAction(task, step);
      if (step.run === undefined) {
        return { outcome: 'inconclusive', summary: 'action not yet supported', stdout: '', exitCode: null, output: '' };
      }
      const withChanged = { ...env, ...changedReposEnv(await this.changedRepos(ctx, pod)) };
      const command: VerificationCommand = { id: step.id, command: 'sh', args: ['-c', step.run], env: withChanged, timeoutSeconds: DEFAULT_RUN_TIMEOUT_SECONDS };
      return await (pod ? this.runInPod(pod, step, withChanged, mask) : this.runGuarded(task, run, command, ref, mask));
    } catch (error) {
      return { outcome: 'inconclusive', summary: mask(errorMessage(error)), stdout: '', exitCode: null, output: '' };
    }
  }
}

/** Expression values reach a `run:` script as env vars, never as shell text, so ticket or step output cannot inject commands. */
function resolveStep(step: WorkflowStepDefinition, context: ExpressionContext): [WorkflowStepDefinition, Record<string, string>] {
  const env: Record<string, string> = {};
  const toEnv = (text: string): string =>
    interpolate(text, context, (value) => {
      const name = `HARMONIC_EXPR_${Object.keys(env).length}`;
      env[name] = value;
      return `"\${${name}}"`;
    });
  const rendersPrompt = step.uses === 'agent' || step.uses === 'critic';
  const withValues =
    step.with &&
    Object.fromEntries(
      Object.entries(step.with).map(([key, value]) => [key, typeof value !== 'string' || (rendersPrompt && (key === 'prompt' || key === 'continuePrompt')) ? value : step.uses === 'post-merge-check' && key === 'run' ? toEnv(value) : interpolate(value, context)]),
    );
  const run = step.run === undefined ? undefined : toEnv(step.run);
  return [{ ...step, run, with: withValues }, env];
}

async function isDirty(cwd: string, pod?: PodSession): Promise<boolean> {
  if (!pod) return Git.isDirty(cwd);
  const result = await pod.run('git status --porcelain', {}, POD_GIT_TIMEOUT_MS, cwd);
  if (result.code !== 0) throw new Error(`git status failed in the pod: ${result.stderr.trim()}`);
  return result.stdout.trim().length > 0;
}

async function dirtyRepos(repos: readonly RepoCheckout[], pod?: PodSession, onError?: () => boolean): Promise<string[]> {
  const dirty: string[] = [];
  for (const { path, dir } of repos) {
    if (await (onError ? isDirty(dir, pod).catch(onError) : isDirty(dir, pod))) dirty.push(path);
  }
  return dirty;
}

async function markRepos(repos: readonly RepoCheckout[], pod?: PodSession): Promise<Map<string, GitMark>> {
  const marks = new Map<string, GitMark>();
  for (const { path, dir } of repos) marks.set(path, await markGit(dir, pod));
  return marks;
}

const POD_MARK_SCRIPT = `head=$(git rev-parse HEAD)
branch=$(git rev-parse --abbrev-ref HEAD)
oid=
if [ "$branch" != HEAD ]; then oid=$(git rev-parse "refs/heads/$branch"); fi
commits=$(git rev-list --count HEAD)
printf '%s\\n%s\\n%s\\n%s\\n' "$head" "$branch" "$oid" "$commits"`;

async function markGit(cwd: string, pod?: PodSession): Promise<GitMark> {
  if (pod) {
    const result = await pod.run(POD_MARK_SCRIPT, {}, POD_GIT_TIMEOUT_MS, cwd);
    if (result.code !== 0) throw new Error(`git failed in the pod: ${result.stderr.trim()}`);
    const [head = '', branch = '', oid = '', commits = '0'] = result.stdout.split('\n');
    return { head, branch, branchOid: oid === '' ? null : oid, commits: Number(commits) };
  }
  const head = await Git.headOid(cwd);
  if (head === null) return { head, branch: (await Git.symbolicBranch(cwd)) ?? 'HEAD', branchOid: null, commits: 0 };
  const branch = await Git.currentBranch(cwd);
  return {
    head,
    branch,
    branchOid: branch === 'HEAD' ? null : await Git.revParse(cwd, `refs/heads/${branch}`),
    commits: await Git.commitCount(cwd, 'HEAD'),
  };
}

function withNumber<T extends { url: string }>(pullRequest: T): T & { number?: number } {
  const match = /\/(\d+)\/?$/.exec(pullRequest.url);
  return match ? { ...pullRequest, number: Number(match[1]) } : pullRequest;
}

function pullRequestsStep({ opened, failures }: PullRequestsResult, namesRepos: boolean, mask: (text: string) => string): StepResult {
  const [first] = opened;
  const outputs: Partial<WorkflowStepOutputs> = {
    ...(first ? withNumber({ url: first.url }) : {}),
    ...(opened.length > 1 || (first && failures.length > 0) ? { pullRequests: opened.map(withNumber) } : {}),
  };
  if (failures.length === 0) return { outcome: 'pass', summary: `opened ${opened.map(({ url }) => url).join(', ')}`, stdout: '', exitCode: null, output: '', outputs };
  if (!namesRepos) return { ...inconclusiveStep(failures.map(({ detail }) => detail).join('; '), mask), outputs };
  const named = failures.map(({ repo, detail }) => `${repo === HOME_REPO_PATH ? 'the Home Repo' : `Child Repo ${repo}`}: ${detail}`);
  return { ...inconclusiveStep(named.join('; '), mask), outcome: 'fail', outputs };
}
