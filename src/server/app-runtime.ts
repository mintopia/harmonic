import { join } from 'node:path';
import { defaultBranchPostMerge, type PostMergeHook } from '../execution/branch-merge.js';
import type { AsyncDbHandle } from '../db/async.js';
import { dropIndexForPath } from '../execution/code-index.js';
import { Git } from '../execution/git.js';
import { removeTaskWorktree } from '../execution/task-worktree.js';
import { LOCAL_TARGET } from '../execution/execution-targets.js';
import { BranchRetirementCoordinator } from '../execution/branch-retirement.js';
import { attempts as attemptsTable, type TaskRow, type AttemptRow } from '../db/schema.js';
import { desc, eq } from 'drizzle-orm';
import { CrashRecoveryCoordinator } from '../execution/crash-recovery.js';
import { Runner } from '../execution/runner.js';
import { convertEditedEpicFixPrompts } from '../domain/epic-fix-prompt.js';
import { TaskArchive } from '../archive/task-archive.js';
import { TranscriptCapture } from '../execution/transcript-capture.js';
import { EpicOperations } from '../execution/epic-operations.js';
import { ConversationDriver, createHarnessProcessSpawn } from '../execution/conversation-driver.js';
import { AutoRunner } from '../execution/auto-runner.js';
import { TargetGate } from '../execution/target-gate.js';
import { forEachYielding } from '../reliability/yield.js';
import { GlobalPause } from '../execution/global-pause.js';
import { GitCircuitBreaker } from '../execution/git-failure.js';
import { EventLoopMonitor } from '../reliability/event-loop-monitor.js';
import { HostLoadSampler } from '../host-load.js';
import { WorkspaceWatcher } from '../domain/workspace-watcher.js';
import { logger } from '../logger.js';
import { ProcessGroupJournal } from '../execution/process-groups.js';
import { errorMessage, type FireAndForget } from '../error-handling.js';
import { createTypesafeClassifierBackend } from '../domain/typesafe-classifier.js';
import { RouteClassifier, createHarnessClassifierBackend, createOpenAiCompatibleClassifierBackend } from '../domain/route-classifier.js';
import { createAcpCriticDrive } from '../verification/critic.js';
import { createChildProcessSpawn } from '../verification/command-verifier.js';
import { singleFlight } from '../reliability/single-flight.js';
import type { Scheduler } from '../scheduler/scheduler.js';
import { AutoDrive } from '../execution/auto-drive.js';
import { TrackerPollerManager } from '../tracker/manager.js';
import { TrackerEpicService, type EpicService } from '../tracker/epic-service.js';
import { WorkflowStepRunStore } from '../domain/workflow-step-runs.js';
import type { MirrorClaim } from '../execution/auto-runner.js';
import { operationRegistry, startOperation } from '../telemetry/operations.js';
import { EventBus } from './bus.js';
import { SettingsUpdateAvailabilityStore } from '../upgrade/update-check.js';
import { UpgradeCoordinator, type UpgradeCancellation, type UpgradeIdleHandoffOutcome } from '../upgrade/upgrade-coordinator.js';
import { SessionRetirementCoordinator } from '../domain/session-retirement-coordinator.js';
import { EscalationService } from '../domain/escalation.js';
import type { AppOptions } from './app-context.js';
import type { Stores } from './app-stores.js';
import type { WorktreeServices } from './app-worktrees.js';
import type { DistributionMode } from '../distribution-mode.js';
import { touchStartupProgress } from '../reliability/startup-progress.js';
import { createTrackerResolver } from '../tracker/adapter.js';
import { createRepositoryResolver } from '../repository/resolve.js';
import { withLibraryPrompts } from '../domain/prompt-library-sources.js';
import type { PromptLibrary } from '../domain/prompt-library-store.js';
import type { WorkflowLibrary } from '../domain/workflow-library-store.js';
import { defaultPodApiFactory } from '../execution/kubernetes-pods.js';
import { RepositoryPassService } from '../repository-proxy/pass-service.js';

function createLifecycleTracking(
  bus: EventBus,
  attempts: Stores['attempts'],
  taskEvents: Stores['taskEvents'],
  tasks: Stores['tasks'],
  sessionStore: Stores['sessions'],
  fireAndForget: FireAndForget,
): {
  recordAttemptLifecycleBestEffort: (run: Pick<AttemptRow, 'id'>, payload: Record<string, unknown>) => void;
  recordTaskEventBestEffort: (task: Pick<TaskRow, 'id'>, payload: Record<string, unknown>) => void;
  sessionRetirement: SessionRetirementCoordinator;
  drainRetirement: () => Promise<number>;
  branchRetirement: BranchRetirementCoordinator;
} {
  const recordAttemptLifecycleBestEffort = (run: Pick<AttemptRow, 'id'>, payload: Record<string, unknown>): void => {
    fireAndForget(async () => bus.emit('attempt_event', await attempts.appendEvent(run.id, { type: 'lifecycle', payload })), {
      op: 'app.recordAttemptLifecycle',
      level: 'debug',
      context: { attemptId: run.id, event: String(payload.event) },
    });
  };
  const recordTaskEventBestEffort = (task: Pick<TaskRow, 'id'>, payload: Record<string, unknown>): void => {
    fireAndForget(
      async () => {
        await taskEvents.appendEvent(task.id, payload);
        bus.emit('step_changed', { taskId: task.id });
      },
      { op: 'app.recordTaskEvent', level: 'debug', context: { taskId: task.id, event: String(payload.event) } },
    );
  };
  const sessionRetirement = new SessionRetirementCoordinator(
    sessionStore,
    attempts,
    (repoDir, worktreePath) =>
      removeTaskWorktree(repoDir, worktreePath)
        .then(() => dropIndexForPath(worktreePath)),
    undefined,
    undefined,
    (run, worktree, outcome) => {
      switch (outcome.kind) {
        case 'removed':
          return recordAttemptLifecycleBestEffort(run, { event: 'retired', worktree });
        case 'kept':
          return recordAttemptLifecycleBestEffort(run, { event: 'worktree-kept', worktree, reason: outcome.clones });
        case 'failed':
          return recordAttemptLifecycleBestEffort(run, { event: 'retired', worktree, error: outcome.error });
      }
    },
  );
  const drainRetirement = singleFlight(() => sessionRetirement.drain());
  const branchRetirement = new BranchRetirementCoordinator(attempts, tasks, Git, logger.error, (attemptId, payload) =>
    recordAttemptLifecycleBestEffort({ id: attemptId }, payload),
  );
  return { recordAttemptLifecycleBestEffort, recordTaskEventBestEffort, sessionRetirement, drainRetirement, branchRetirement };
}

/** Reconcile crash-interrupted Attempts, requeue orphaned working Tasks, and sweep dangling keys. */
async function runStartupRecovery(deps: {
  attempts: Stores['attempts'];
  tasks: Stores['tasks'];
  auth: Stores['auth'];
  bus: EventBus;
  archive: TaskArchive;
  sessionTranscriptPath: (sessionRowId: number) => Promise<string | null>;
  stepRuns: WorkflowStepRunStore;
}): Promise<void> {
  const { attempts, tasks, auth, bus, archive, sessionTranscriptPath, stepRuns } = deps;
  const crashRecovery = new CrashRecoveryCoordinator(attempts, tasks, {
    onEpicAttemptInterrupted: (attempt) => { bus.emit('attempt_changed', attempt); },
    archive,
    sessionTranscriptPath,
    stepRuns,
  });
  await crashRecovery.reconcile();
  for (const orphan of await tasks.list({ state: 'working' })) {
    await tasks.setState(orphan.id, 'ready');
  }
  await auth.sweepOrphanedAttemptKeys();
  await auth.sweepOrphanedConversationKeys();
}

function createObservability(
  opts: AppOptions,
  bus: EventBus,
  settingsStore: Stores['settingsStore'],
  workspaces: Stores['workspaces'],
): { loopMonitor: EventLoopMonitor | undefined; hostLoad: HostLoadSampler; workspaceWatcher: WorkspaceWatcher } {
  const eventLoopTuning = opts.reliabilityTuning?.eventLoop;
  const loopMonitor =
    eventLoopTuning?.enabled === false
      ? undefined
      : new EventLoopMonitor({ probeMs: eventLoopTuning?.probeMs, stallMs: eventLoopTuning?.stallMs });
  const hostLoad = new HostLoadSampler(bus);
  const workspaceWatcher = new WorkspaceWatcher(
    () => settingsStore.getGlobal().fileWatcherDebounceMs,
    {
      fsChanged: (workspaceId) => bus.emit('fs_changed', { workspaceId }),
      gitStatus: (workspaceId, status) => bus.emit('git_status', { workspaceId, ...status }),
    },
    async (workspaceId) => (await workspaces.list()).find((workspace) => workspace.id === workspaceId),
  );
  return { loopMonitor, hostLoad, workspaceWatcher };
}

function createUpgrade(deps: {
  opts: AppOptions;
  runningVersion: string;
  asyncDb: AsyncDbHandle;
  settingsStore: Stores['settingsStore'];
  attempts: Stores['attempts'];
  conversationDriver: ConversationDriver;
  notifier: Stores['notifier'];
}): UpgradeCoordinator {
  const { opts, runningVersion, asyncDb, settingsStore, attempts, conversationDriver, notifier } = deps;
  const externalInstall = opts.installMode?.kind === 'external';
  const onUpgradeIdle = opts.onUpgradeIdle === undefined
    ? undefined
    : async (version: string, cancellation: UpgradeCancellation): Promise<UpgradeIdleHandoffOutcome | void> => {
      try {
        return await opts.onUpgradeIdle?.(version, cancellation);
      } catch (error) {
        const abort = startOperation({ type: 'upgrade.abort', attributes: { 'upgrade.version': version } });
        try {
          logger.error(`upgrade to ${version} aborted: ${String(error)}`, { version });
          await notifier.notify('update.failed');
          abort.end();
        } catch (abortError) {
          abort.fail(abortError);
          throw abortError;
        }
        throw error;
      }
    };
  return new UpgradeCoordinator({
    version: runningVersion,
    store: new SettingsUpdateAvailabilityStore(asyncDb),
    settings: settingsStore,
    attempts,
    operations: () => operationRegistry.list(),
    conversations: conversationDriver,
    ...(opts.migrationRequired === undefined ? {} : { migrationRequired: opts.migrationRequired }),
    ...(externalInstall ? { externalInstall: true } : {}),
    ...(onUpgradeIdle === undefined ? {} : { onIdle: onUpgradeIdle }),
    ...(opts.readRollback === undefined ? {} : { readRollback: opts.readRollback }),
    ...(opts.clearRollback === undefined ? {} : { clearRollback: opts.clearRollback }),
  });
}

export interface Runtime {
  conversationDriver: ConversationDriver;
  sessionRetirement: SessionRetirementCoordinator;
  drainRetirement: () => Promise<number>;
  runner: Runner;
  routeClassifier: RouteClassifier;
  globalPause: GlobalPause;
  escalation: EscalationService;
  autoDrive: AutoDrive;
  autoRunner: AutoRunner;
  upgrade: UpgradeCoordinator;
  epicService: EpicService;
  trackerManager: TrackerPollerManager;
  hostLoad: HostLoadSampler;
  workspaceWatcher: WorkspaceWatcher;
  loopMonitor: EventLoopMonitor | undefined;
  archive: TaskArchive;
  transcripts: TranscriptCapture;
}

export async function createRuntime(deps: {
  opts: AppOptions;
  promptLibrary: PromptLibrary;
  workflowLibrary: WorkflowLibrary;
  stores: Stores;
  worktrees: WorktreeServices;
  bus: EventBus;
  scheduler: Scheduler;
  asyncDb: AsyncDbHandle;
  worktreesDir: string;
  managedWorktreesRoot: string;
  distributionMode: DistributionMode;
  runningVersion: string;
  fireAndForget: FireAndForget;
}): Promise<Runtime> {
  const { opts, bus, scheduler, asyncDb, worktreesDir, managedWorktreesRoot, distributionMode, runningVersion, fireAndForget } = deps;
  const { tasks, attempts, taskEvents, settingsStore, workspaces, conversations, permissionRules, auth, notifier, epicMergeEvents, sessions: sessionStore, secrets } = deps.stores;
  const resolveTracker = createTrackerResolver(secrets);
  const resolveRepository = createRepositoryResolver(secrets);

  const spawnProcessGroup = await new ProcessGroupJournal(asyncDb, fireAndForget).reapOrphans();
  const criticDrive = opts.criticDrive ?? createAcpCriticDrive(spawnProcessGroup);
  const commandSpawn = createChildProcessSpawn(spawnProcessGroup);
  touchStartupProgress(opts.dataDir);

  let upgradeRef: UpgradeCoordinator | undefined;
  const conversationDriver = new ConversationDriver(conversations, () => settingsStore.getGlobal(), {
    events: {
      onEvent: (event) => bus.emit('conversation_event', event),
      onPermissionRequest: (pending) => bus.emit('permission_request', pending),
      onElicitationRequest: (pending) => bus.emit('elicitation_request', pending),
      onCommandsUpdate: (payload) => bus.emit('conversation_commands', payload),
    },
    rules: permissionRules,
    processSpawn: createHarnessProcessSpawn(spawnProcessGroup),
    fireAndForget,
    keys: {
      mint: async (conversationId) =>
        (await auth.createKey(`conversation-${conversationId}`, { scope: 'conversation', conversationId })).token,
      revoke: (conversationId) => auth.deleteKeysForConversation(conversationId),
    },
    onTurnSettled: () => fireAndForget(() => upgradeRef?.reconcile(), { op: 'upgrade.reconcile', level: 'error' }),
    allowedRoots: async () => [...(await workspaces.list()).map((w) => w.workingDir), managedWorktreesRoot],
  });
  const { recordAttemptLifecycleBestEffort, recordTaskEventBestEffort, sessionRetirement, drainRetirement, branchRetirement } = createLifecycleTracking(bus, attempts, taskEvents, tasks, sessionStore, fireAndForget);
  let runnerRef: Runner | undefined;
  let globalPauseRef: GlobalPause | undefined;
  let trackerManagerRef: TrackerPollerManager | undefined;
  let epicServiceRef: EpicService | undefined;
  const pendingPostMerge: Parameters<PostMergeHook>[0][] = [];
  const postMerge: PostMergeHook = defaultBranchPostMerge(
    async (repoDir, defaultBranch) => {
      try {
      if (!trackerManagerRef) {
        pendingPostMerge.push({ repoDir, baseBranch: defaultBranch });
        return;
      }
      await epicServiceRef?.refreshAfterDefaultBranchAdvance(repoDir, defaultBranch);
      } catch (err) {
        logger.error(`post-merge Epic refresh failed: ${String(err)}`);
      }
    },
  );
  const onFailedAttemptRequeued = (task: TaskRow, reason: string): void =>
    fireAndForget(() => notifier.notify('task.failed', task, { reason }), { op: 'notifier.taskFailed', level: 'warn', context: { taskId: task.id } });
  const onTaskMerged = (task: TaskRow): void =>
    fireAndForget(() => notifier.recordMerged(task), { op: 'notifier.taskMerged', level: 'warn', context: { taskId: task.id } });
  const archive = new TaskArchive({
    dataDir: opts.dataDir,
    ensureArchiveId: (taskId) => tasks.ensureArchiveId(taskId),
    workspaceName: async (workspaceId) => {
      try {
        return (await workspaces.get(workspaceId)).name;
      } catch {
        return null;
      }
    },
  });
  const promptConfig = () => withLibraryPrompts(settingsStore.getGlobal(), deps.promptLibrary);
  const transcripts = new TranscriptCapture(sessionStore, promptConfig);
  touchStartupProgress(opts.dataDir);
  await runStartupRecovery({
    attempts, tasks, auth, bus, archive,
    sessionTranscriptPath: (id) => transcripts.ensureSessionTranscript(id),
    stepRuns: new WorkflowStepRunStore(asyncDb),
  });
  touchStartupProgress(opts.dataDir);
  const getWorkspaceRow = async (id: number | null) => {
    if (id == null) return undefined;
    try {
      return await workspaces.get(id);
    } catch {
      return undefined;
    }
  };
  const autoDrive = new AutoDrive(
    (task) => trackerManagerRef?.urlFor(task.workspaceId, task.trackerRef) ?? null,
    resolveTracker,
    getWorkspaceRow,
    (workspaceId, ref) => tasks.epicKind(workspaceId, ref),
    (task, commit) => {
      fireAndForget(async () => {
        const payload = {
          event: 'ticket-closed',
          trackerRef: task.trackerRef != null ? String(task.trackerRef) : null,
          ...(commit ? { commitOid: commit.oid, paths: commit.paths } : {}),
        };
        const run = (await attempts.listForTask(task.id)).at(-1);
        if (run) recordAttemptLifecycleBestEffort(run, payload);
        else recordTaskEventBestEffort(task, payload);
      }, { op: 'autoDrive.recordTicketClosed', level: 'warn', context: { taskId: task.id } });
    },
    (task, error) => {
      fireAndForget(async () => {
        const payload = {
          event: 'ticket-close-failed',
          trackerRef: task.trackerRef != null ? String(task.trackerRef) : null,
          error: errorMessage(error),
        };
        const run = (await attempts.listForTask(task.id)).at(-1);
        if (run) recordAttemptLifecycleBestEffort(run, payload);
        else recordTaskEventBestEffort(task, payload);
      }, { op: 'autoDrive.recordTicketCloseFailed', level: 'warn', context: { taskId: task.id } });
    },
    resolveRepository,
    (run, opened) => attempts.update(run.id, { pullRequestUrl: opened[0]?.url ?? null, pullRequests: opened }).then(() => undefined),
  );
  const epicOperations = new EpicOperations();
  const gitBreaker = new GitCircuitBreaker();
  await convertEditedEpicFixPrompts(deps.promptLibrary, settingsStore.getGlobal(), settingsStore.getRetired());
  const routeClassifier = new RouteClassifier(promptConfig, {
    typesafe: createTypesafeClassifierBackend({ reveal: (workspaceId, name) => secrets.reveal(workspaceId, name) }),
    harness: createHarnessClassifierBackend({ drive: criticDrive, getConfig: () => settingsStore.getGlobal() }),
    'openai-compatible': createOpenAiCompatibleClassifierBackend({ reveal: (workspaceId, name) => secrets.reveal(workspaceId, name) }),
  }, () => deps.promptLibrary.enginePrompts());
  const runner = new Runner(tasks, asyncDb, promptConfig, {
    isGloballyPaused: () => globalPauseRef?.isLatched ?? false,
    onGloballyPaused: async (taskId) => { await globalPauseRef?.track(taskId); },
    events: {
      onAttemptEvent: (event) => bus.emit('attempt_event', event),
      onAttemptLogEvent: (event) => bus.emitAttemptLog(event),
      onAttemptFinished: (run) => bus.emit('attempt_changed', run),
      onAttemptUsage: (payload) => bus.emit('attempt_usage', payload),
      onStepChanged: (taskId) => fireAndForget(
        async () => {
          const latest = await asyncDb.read((db) => db.select({ id: attemptsTable.id }).from(attemptsTable).where(eq(attemptsTable.taskId, taskId)).orderBy(desc(attemptsTable.id)).limit(1).get());
          bus.emit('step_changed', { taskId, attemptId: latest?.id ?? null });
        },
        { op: 'app.stepChanged', level: 'debug', context: { taskId } },
      ),
      onEpicMergeStep: (payload) => bus.emit('epic_changed', payload),
      onTaskEvent: (taskId) => bus.emit('step_changed', { taskId }),
    },
    gitBreaker,
    epicBaseNotReady: (task) => epicServiceRef?.epicBaseNotReady(task) ?? 'ready',
    postMerge,
    worktreesDir,
    spendGuardrail: opts.runnerTuning?.spendGuardrail,
    criticDrive,
    routeClassifier,
    commandSpawn,
    spawnProcessGroup,
    fireAndForget,
    sessionRetirement,
    onFailedAttemptRequeued,
    onTaskMerged,
    taskEvents,
    keys: {
      mint: async (attemptId) => (await auth.createKey(`attempt-${attemptId}`, { scope: 'attempt', attemptId })).token,
      revoke: (attemptId) => auth.deleteKeysForAttempt(attemptId),
    },
    autoDrive,
    urlFor: (task) => trackerManagerRef?.urlFor(task.workspaceId, task.trackerRef) ?? null,
    getWorkspace: getWorkspaceRow,
    agentMessages: deps.stores.agentMessages,
    archive,
    promptLibrary: deps.promptLibrary,
    workflows: {
      library: deps.workflowLibrary,
      secrets,
      workspaceName: async (workspaceId) => (await workspaces.get(workspaceId)).name,
      pods: { targets: deps.stores.executionTargets, passes: new RepositoryPassService(deps.stores.globalSecrets), apiFactory: opts.podApiFactory ?? defaultPodApiFactory },
      podTranscriptDir: join(opts.dataDir, 'pod-transcripts'),
    },
  });
  runnerRef = runner;
  const globalPause = new GlobalPause(tasks, runner, asyncDb);
  globalPauseRef = globalPause;
  await globalPause.rebuild();
  touchStartupProgress(opts.dataDir);
  await runner.backfillUsage();
  touchStartupProgress(opts.dataDir);
  const escalation = new EscalationService(attempts, tasks, {
    resume: (task, guidance, options) => runner.resumeWithGuidance(task, guidance, options),
    cleanup: (task, run) => runner.cleanupClosed(task, run),
    candidateHead: (task, run) => runner.candidateHead(task, run),
    acceptWorkflow: (task, run) => runner.acceptWorkflowStep(task, run),
  });
  touchStartupProgress(opts.dataDir);
  await drainRetirement();
  touchStartupProgress(opts.dataDir);
  const { loopMonitor, hostLoad, workspaceWatcher } = createObservability(opts, bus, settingsStore, workspaces);
  const mirror: MirrorClaim = {
    advertiseClaim: async (task) => {
      await trackerManagerRef?.coordinatorFor(task.workspaceId)?.advertiseClaim(task);
    },
  };
  deps.stores.executionTargets.attachTickets({
    byTarget: async () => {
      const found = new Map<string, { running: number[]; waiting: number[] }>();
      await forEachYielding(await tasks.list({ state: ['ready', 'working'] }), async (task) => {
        const target = (await runner.kubernetesTargetOfTask(task)) ?? LOCAL_TARGET;
        const entry = found.get(target) ?? { running: [], waiting: [] };
        (task.state === 'working' ? entry.running : entry.waiting).push(task.id);
        found.set(target, entry);
      });
      return found;
    },
    escalate: (taskId, reason) => runner.escalateForTarget(taskId, reason),
  });
  const autoRunner = new AutoRunner(
    tasks,
    attempts,
    runner,
    () => settingsStore.getGlobal(),
    () => workspaces.list(),
    {
      mirror,
      epicBaseNotReady: (task) => epicServiceRef?.epicBaseNotReady(task) ?? 'ready',
      gitBreaker,
      targetGate: new TargetGate({ targets: deps.stores.executionTargets, targetOf: (task) => runner.kubernetesTargetOfTask(task) }),
      onSkipReasonChanged: (task) => bus.emit('task_changed', task),
    },
  );
  const upgrade = createUpgrade({ opts, runningVersion, asyncDb, settingsStore, attempts, conversationDriver, notifier });
  upgradeRef = upgrade;
  if (distributionMode === 'packaged') {
    touchStartupProgress(opts.dataDir);
    await upgrade.settleOnBoot();
    touchStartupProgress(opts.dataDir);
  }
  const epicService = new TrackerEpicService(
    tasks,
    () => workspaces.list(),
    {
      integration: {
        getConfig: promptConfig,
        prompts: () => deps.promptLibrary.enginePrompts(),
        mergeEpicIntegration: (input) => runnerRef!.mergeEpicIntegration(input),
        commandSpawn,
        workflows: {
          library: deps.workflowLibrary,
          stepRuns: new WorkflowStepRunStore(asyncDb),
          secrets,
          resolvePrompt: (text) => deps.promptLibrary.resolve(text),
          drive: { run: (req) => (req.task ? runnerRef!.runEpicAgentTurn(req) : criticDrive.run(req)) },
        },
      },
      operations: epicOperations,
      dispatchRefreshResolution: (target, detail, escalate, retry) => runnerRef!.enqueueEpicRefreshResolution(target, detail, escalate, retry),
      epicMergeEvents,
      epicAttempts: attempts,
      worktreesDir,
      onEpicAttemptChanged: (attempt) => bus.emit('attempt_changed', attempt),
      onEpicMergeStep: (payload) => bus.emit('epic_changed', payload),
      onEpicIntegrated: (payload) => {
        bus.emit('epic_integrated', payload);
        fireAndForget(() => branchRetirement.reconcile(), {
          op: 'app.branchRetirement.reconcileAfterIntegration',
          level: 'error',
          context: payload,
        });
      },
      fireAndForget,
      resolveAdapter: resolveTracker,
    },
  );
  epicServiceRef = epicService;
  const trackerManager = new TrackerPollerManager(tasks, () => workspaces.list(), {
    epicService,
    resolveAdapter: resolveTracker,
    resolveRepository,
    scheduler,
    workStartAllowed: () => upgrade.workStartAllowed(),
    closeTicket: (task) => autoDrive.retryTicketClose(task),
  });
  trackerManagerRef = trackerManager;
  for (const merged of pendingPostMerge.splice(0)) await postMerge(merged);

  fireAndForget(() => branchRetirement.reconcile(), { op: 'app.branchRetirement.reconcile', level: 'error' });

  return {
    conversationDriver,
    sessionRetirement,
    drainRetirement,
    runner,
    routeClassifier,
    globalPause,
    escalation,
    autoDrive,
    autoRunner,
    upgrade,
    epicService,
    trackerManager,
    hostLoad,
    workspaceWatcher,
    loopMonitor,
    archive,
    transcripts,
  };
}
