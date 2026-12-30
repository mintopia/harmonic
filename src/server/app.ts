import { BackgroundWork } from '../error-handling.js';
import { LOCAL_TARGET } from '../execution/execution-targets.js';
import { directWorkspacesUsing, repositoryLessWorkspacesUsing } from '../execution/workspace-execution-targets.js';
import Fastify from 'fastify';
import { join, resolve } from 'node:path';
import { openAsyncDb } from '../db/async.js';
import { openStatsReader } from '../db/stats-reader.js';
import { EventBus } from './bus.js';
import { operationRegistry } from '../telemetry/operations.js';
import { Scheduler } from '../scheduler/scheduler.js';
import { detectDistributionMode } from '../distribution-mode.js';
import { fetchPublishedVersions, SettingsUpdateAvailabilityStore, UpdateCheck } from '../upgrade/update-check.js';
import { readPackageManifest } from './routes/openapi.js';
import { createStores } from './app-stores.js';
import { createWorktreeServices } from './app-worktrees.js';
import { createRuntime } from './app-runtime.js';
import { modelChoiceRefusal, unpinnedModelRefusal } from '../domain/model-catalog.js';
import { resolveModelOption } from '../domain/model-options.js';
import { migrateSettingsToWorkflows } from '../domain/settings-workflow-migration.js';
import { migrateEpicSettingsToWorkflows } from '../domain/epic-settings-workflow-migration.js';
import { convertEditedPrompts } from '../domain/prompt-library-sources.js';
import { convertRetiredEditedPrompts } from '../domain/retired-settings.js';
import { isNotNull } from 'drizzle-orm';
import { tasks } from '../db/schema.js';
import { PromptLibrary } from '../domain/prompt-library-store.js';
import { WorkflowLibrary } from '../domain/workflow-library-store.js';
import { registerAppJobs } from './app-jobs.js';
import { registerAppExports } from './app-exports.js';
import { registerBusListeners } from './app-bus-listeners.js';
import { registerPlugins } from './app-plugins.js';
import { registerAuthHook } from './app-auth-hook.js';
import { registerCors } from './cors.js';
import { registerRouteRecorder, registerErrorHandler, registerServerErrorLogging, fastifyLogger } from './app-hooks.js';
import { registerShutdown, registerStartup } from './app-lifecycle.js';
import { registerRoutes } from './app-routes.js';
import {
  createAppContexts,
  type App,
  type AppContext,
  type AppOptions,
  type RegisteredRoute,
} from './app-context.js';

export type {
  AppOptions,
  AppContext,
  PersistenceContext,
  ExecutionContext,
  TrackingContext,
  AppContexts,
  RegisteredRoute,
  App,
} from './app-context.js';
export { createPersistenceContext, createExecutionContext, createTrackingContext, createAppContexts } from './app-context.js';

export async function buildApp(opts: AppOptions): Promise<App> {
  const distributionMode = opts.distributionMode ?? detectDistributionMode();
  const asyncDb = await openAsyncDb(opts.dataDir);
  const statsReader = openStatsReader(opts.dataDir);
  const worktreesDir = join(opts.dataDir, 'worktrees');
  const managedWorktreesRoot = resolve(worktreesDir);
  const bus = new EventBus();
  const background = new BackgroundWork();
  const { fireAndForget } = background;
  const scheduler = new Scheduler(asyncDb, (jobs) => bus.emit('scheduled_jobs', jobs));
  const runningVersion = opts.version ?? readPackageManifest().version;
  const updateCheck = new UpdateCheck({
    version: runningVersion,
    published: opts.updateCheckPublished ?? fetchPublishedVersions,
    store: new SettingsUpdateAvailabilityStore(asyncDb),
  });
  operationRegistry.setBus(bus);

  const stores = await createStores({ opts, asyncDb, bus, fireAndForget });
  const worktrees = createWorktreeServices({
    workspaces: stores.workspaces,
    tasks: stores.tasks,
    bus,
    worktreesDir,
    managedWorktreesRoot,
  });
  const promptLibrary = new PromptLibrary(opts.dataDir);
  await promptLibrary.load();
  await convertEditedPrompts(promptLibrary, stores.settingsStore.getGlobal());
  await convertRetiredEditedPrompts(promptLibrary, stores.settingsStore.getRetired());
  const workflowLibrary = new WorkflowLibrary(opts.dataDir, {
    modelChecks: {
      optionUsable: async (code) => {
        const config = stores.settingsStore.getGlobal();
        if (resolveModelOption(code, { config }).kind === 'found') return true;
        return (await stores.workspaces.list()).some((ws) => resolveModelOption(code, { workspace: ws, config }).kind === 'found');
      },
      modelRefusal: (pinnedHarness, model) => {
        const { harnesses } = stores.settingsStore.getGlobal();
        return pinnedHarness === undefined ? unpinnedModelRefusal(harnesses, model) : modelChoiceRefusal(harnesses, pinnedHarness, model);
      },
    },
    targetCheck: (name) => ({
      known: async (target) => target === LOCAL_TARGET || (await stores.executionTargets.find(target)) !== null,
      directWorkspaces: async () => directWorkspacesUsing(name, await stores.workspaces.list(), stores.settingsStore.getGlobal()),
      repositoryLessWorkspaces: async () => repositoryLessWorkspacesUsing(name, await stores.workspaces.list(), stores.settingsStore.getGlobal()),
    }),
    referencedVersions: async () => new Set((await asyncDb.read((db) => db.selectDistinct({ ref: tasks.workflowRef }).from(tasks).where(isNotNull(tasks.workflowRef)).all())).map((r) => r.ref!)),
  });
  await workflowLibrary.load();
  promptLibrary.attachWorkflows(workflowLibrary);
  await migrateSettingsToWorkflows({ db: asyncDb, settings: stores.settingsStore, prompts: promptLibrary, workflows: workflowLibrary, workspaces: stores.workspaces, tasks: stores.tasks });
  await migrateEpicSettingsToWorkflows({ db: asyncDb, settings: stores.settingsStore, prompts: promptLibrary, workflows: workflowLibrary, workspaces: stores.workspaces });
  const runtime = await createRuntime({
    opts,
    promptLibrary,
    workflowLibrary,
    stores,
    worktrees,
    bus,
    scheduler,
    asyncDb,
    worktreesDir,
    managedWorktreesRoot,
    distributionMode,
    runningVersion,
    fireAndForget,
  });

  registerAppJobs(scheduler, {
    registrations: opts.scheduledJobRegistrations,
    metricsSummary: opts.metricsSummary,
    distributionMode,
    updateCheck,
    drainRetirement: runtime.drainRetirement,
    reconcileWorktrees: worktrees.reconcileWorktrees,
    trackerManager: runtime.trackerManager,
    notifications: stores.notifications,
  });
  registerBusListeners(bus, {
    autoRunner: runtime.autoRunner,
    upgrade: runtime.upgrade,
    publishWorktrees: worktrees.publishWorktrees,
    drainRetirement: runtime.drainRetirement,
    tasks: stores.tasks,
    attempts: stores.attempts,
    notifier: stores.notifier,
    fireAndForget,
  });

  const ctx: AppContext = {
    fireAndForget,
    distributionMode,
    runningVersion,
    installMode: opts.installMode ?? { kind: 'systemd' },
    guardMissing: opts.guardMissing ?? false,
    updateCheck,
    upgrade: runtime.upgrade,
    archive: runtime.archive,
    get exporter() {
      return exporter;
    },
    asyncDb,
    statsReader,
    settingsStore: stores.settingsStore,
    workspaces: stores.workspaces,
    tasks: stores.tasks,
    attempts: stores.attempts,
    taskEvents: stores.taskEvents,
    agentMessages: stores.agentMessages,
    sessions: stores.sessions,
    runner: runtime.runner,
    routeClassifier: runtime.routeClassifier,
    conversations: stores.conversations,
    conversationDriver: runtime.conversationDriver,
    permissionRules: stores.permissionRules,
    escalation: runtime.escalation,
    autoRunner: runtime.autoRunner,
    globalPause: runtime.globalPause,
    guardrailEvents: stores.guardrailEvents,
    trackerManager: runtime.trackerManager,
    epicService: runtime.epicService,
    scheduler,
    auth: stores.auth,
    channels: stores.channels,
    secrets: stores.secrets,
    executionTargets: stores.executionTargets,
    workflows: workflowLibrary,
    promptLibrary,
    notifier: stores.notifier,
    notifications: stores.notifications,
    bus,
    hostLoad: runtime.hostLoad,
    workspaceWatcher: runtime.workspaceWatcher,
    worktreeInventory: worktrees.worktreeInventory,
    forceCleanupWorktree: worktrees.forceCleanupWorktree,
    dirtyWorktreeFiles: worktrees.dirtyWorktreeFiles,
    reconcileWorktrees: worktrees.reconcileWorktrees,
    worktreesReconciledAt: worktrees.worktreesReconciledAt,
  };
  const contexts = createAppContexts(ctx);

  const exporter = registerAppExports({ ctx, dataDir: opts.dataDir, epicMergeEvents: stores.epicMergeEvents });

  const app = Fastify({ loggerInstance: fastifyLogger(), maxParamLength: 4096 }) as unknown as App;
  app.decorate('ctx', ctx);
  const registeredRoutes: RegisteredRoute[] = [];
  app.decorate('registeredRoutes', registeredRoutes);
  registerRouteRecorder(app, registeredRoutes);
  registerShutdown(app, {
    trackerManager: runtime.trackerManager,
    scheduler,
    autoRunner: runtime.autoRunner,
    upgrade: runtime.upgrade,
    runner: runtime.runner,
    conversationDriver: runtime.conversationDriver,
    loopMonitor: runtime.loopMonitor,
    hostLoad: runtime.hostLoad,
    workspaceWatcher: runtime.workspaceWatcher,
    statsReader,
    background,
    transcripts: runtime.transcripts,
    asyncDb,
  });
  await registerPlugins(app);
  registerCors(app, opts.corsOrigins ?? { kind: 'off' });
  registerAuthHook(app, stores.auth);
  registerErrorHandler(app);
  registerServerErrorLogging(app);
  registerStartup(app, {
    runner: runtime.runner,
    conversationDriver: runtime.conversationDriver,
    autoRunner: runtime.autoRunner,
    scheduler,
    trackerManager: runtime.trackerManager,
    workspaceWatcher: runtime.workspaceWatcher,
    workspaces: stores.workspaces,
    loopMonitor: runtime.loopMonitor,
    hostLoad: runtime.hostLoad,
    upgrade: runtime.upgrade,
    worktreesDir,
  });
  await registerRoutes(app, ctx, contexts, promptLibrary);
  return app;
}
