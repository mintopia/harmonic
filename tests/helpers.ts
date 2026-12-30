import { DatabaseSync } from 'node:sqlite';
import { parse, stringify } from 'yaml';
import type { CorsPolicy } from '../src/server/cors.js';
import { safeSegment } from '../src/archive/task-archive.js';
import { WorkflowStepRunStore } from '../src/domain/workflow-step-runs.js';
import { randomBytes, scryptSync } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { buildApp, type App } from '../src/server/app.js';
import type { AppConfig, DeepPartial } from '../src/config.js';
import type { HarnessId } from '../src/domain/harness.js';
import { createAcpCriticDrive, type CriticHarnessDrive } from '../src/verification/critic.js';
import { openAsyncDb, type AsyncDbHandle } from '../src/db/async.js';
import { settings, workspaces } from '../src/db/schema.js';
import type { ScheduledJobRegistration } from '../src/scheduler/scheduler.js';
import type { DistributionMode } from '../src/distribution-mode.js';
import { SettingsStore } from '../src/server/settings-store.js';
import { NO_RETIRED } from '../src/domain/retired-settings.js';
import { planSettingsMigration } from '../src/domain/settings-workflow-migration.js';
import { parseLegacyGlobal, parseLegacyWorkspace, pickLegacyGlobal, withLegacyGlobal, type LegacyGlobalPatch, type LegacySettings, type LegacyWorkspacePatch } from '../src/domain/legacy-execution-settings.js';
import { splitLegacyConfig, type LegacyConfigOverrides } from './helpers/legacy-settings.js';

export type { LegacyConfigOverrides };
import { PromptLibrary } from '../src/domain/prompt-library-store.js';
import { WorkflowLibrary } from '../src/domain/workflow-library-store.js';
import { WorkspaceService } from '../src/domain/workspaces.js';
import { BackgroundWork } from '../src/error-handling.js';
import { spawn } from 'node:child_process';
import { signalProcessGroup, type SpawnProcessGroup } from '../src/execution/process-groups.js';
import { createChildProcessSpawn } from '../src/verification/command-verifier.js';

/**
 * Build the one `SettingsStore` a hand-built-service test should share for its
 * whole lifetime. `SettingsStore` throttles disk reloads to once
 * per second, so two instances pointed at the same `dataDir` can disagree for
 * up to that long — every reader (`allWorkspaces`, a hand-built
 * `WorkspaceService`) and writer (`setOverrides`, `workspaces.update`) in a
 * single test must share the instance this returns, never each construct
 * their own.
 */
export function makeSettingsStore(dataDir: string, overrides?: DeepPartial<AppConfig>): Promise<SettingsStore> {
  return SettingsStore.create(dataDir, overrides);
}

/** A `TaskService`/`AutoRunner`-shaped `getWorkspaces` callback over
 * whatever Workspaces already exist in `db` (`startServer` seeds a default one),
 * composed with `settings`'s per-Workspace overrides
 * — the plumbing every domain test that constructs
 * `TaskService` by hand needs, without repeating the select everywhere. `settings`
 * must be the SAME `SettingsStore` instance any override writer in the test
 * uses — see {@link makeSettingsStore}. */
export const allWorkspaces = (db: AsyncDbHandle, settings: SettingsStore) => () =>
  new WorkspaceService(db, settings).list();

/**
 * Seed a single Workspace into a hand-opened async DB, idempotently. Production
 * boot no longer seeds one (first-run onboarding adds the first Workspace), so
 * every domain test that builds services directly over `openAsyncDb` and expects
 * a Workspace to exist calls this after opening. Defaults `workingDir` to the
 * process CWD — the value the old boot-time backfill used for these tests.
 */
export async function seedWorkspace(db: AsyncDbHandle, workingDir: string = process.cwd()): Promise<number> {
  const existing = await db.read((d) => d.select().from(workspaces).orderBy(workspaces.id).get());
  if (existing) return existing.id;
  const now = Date.now();
  const ws = await db.write((d) =>
    d.insert(workspaces).values({ name: 'Default', workingDir, createdAt: now, updatedAt: now }).returning().get(),
  );
  return ws.id;
}

export const STUB_HARNESS = join(import.meta.dirname, 'stub-harness.mjs');

/**
 * Cancel every `working` or `paused` Task, so no hung Harness leaks and none
 * holds its folder against the next test in the file.
 */
export async function cancelRunningTasks(server: TestServer): Promise<void> {
  for (const task of await server.app.ctx.tasks.list({ state: ['working', 'paused'] })) {
    // 409 means the Task settled between the list and the cancel.
    const { status } = await server.api('POST', `/api/tasks/${task.id}/cancel`);
    if (status !== 200 && status !== 409) throw new Error(`cancelling task ${task.id} failed with ${status}`);
  }
}

/** A fresh folder for a Task that must run alongside another: direct-mode Tasks sharing one take turns. */
export const ownWorkingDir = (): string => mkdtempSync(join(tmpdir(), 'harmonic-own-dir-'));

/**
 * Seed a local-markdown ticket file so the mirrored close-after-merge step can
 * find it. A repo whose `docs/agents/issue-tracker.md` names `Path: tickets`
 * resolves a single unnamed scope (base id 0), so `<repo>/tickets/<ref>.md`
 * parses to ticket id `<ref>` (`local-markdown.ts`). An afk auto-merge Task with
 * no on-disk ticket Escalates on close, so integration tests must seed it.
 */
export function seedLocalMarkdownTicket(
  repoDir: string,
  trackerRef: number,
  status = 'ready-for-agent',
  path = 'tickets',
): void {
  const dir = join(repoDir, path);
  mkdirSync(dir, { recursive: true });
  // No blank line before **Status:** — `local-markdown`'s writeStatus regex
  // (`^\s*\*\*Status:`) would otherwise collapse it, so this exact shape is a
  // fixed point of `close` (re-writing the same status leaves the file byte
  // -identical → a direct-isolation Run's worktree stays clean).
  writeFileSync(join(dir, `${trackerRef}.md`), `# ${trackerRef} — ticket ${trackerRef}\n**Status:** ${status}\n`);
}

/** Config overrides registering the stub ACP agent as the given harness. */
export function stubHarness(harnessId: HarnessId = 'claude'): DeepPartial<AppConfig> {
  return {
    harnesses: {
      [harnessId]: {
        command: process.execPath,
        args: [STUB_HARNESS],
        models: [{ id: 'stub-model' }],
        defaultModel: 'stub-model',
        cacheWarmSeconds: 300,
      },
    },
    // Point the chat default at the stub too, so its model stays one of the
    // stub harness's models (the config schema enforces chat.model ∈ models).
    chat: { harness: harnessId, model: 'stub-model' },
    excludedDirectories: ['.git', 'node_modules'],
  } as DeepPartial<AppConfig>;
}

export interface CopilotUsageRow {
  session_id: string;
  model: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  total_nano_aiu?: number | null;
  parent_tool_call_id?: string | null;
}

/** Write a minimal Copilot `session-store.db` with the given usage rows. */
export function writeCopilotUsageDb(dbPath: string, rows: CopilotUsageRow[]): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE IF NOT EXISTS assistant_usage_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    turn_index INTEGER,
    agent_id TEXT,
    parent_tool_call_id TEXT,
    model TEXT NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    reasoning_tokens INTEGER,
    total_nano_aiu INTEGER
  )`);
  const stmt = db.prepare(
    `INSERT INTO assistant_usage_events
       (session_id, parent_tool_call_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_nano_aiu)
     VALUES (@session_id, @parent_tool_call_id, @model, @input_tokens, @output_tokens, @cache_read_tokens, @cache_write_tokens, @total_nano_aiu)`,
  );
  for (const r of rows)
    stmt.run({
      parent_tool_call_id: null,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      total_nano_aiu: null,
      ...r,
    });
  db.close();
}

export interface OpenCodeSessionRow {
  id: string;
  parent_id?: string | null;
  agent?: string;
}

export interface OpenCodeUsageRow {
  session_id: string;
  providerID: string;
  modelID: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export function writeOpenCodeUsageDb(
  dbPath: string,
  sessions: OpenCodeSessionRow[],
  usageRows: OpenCodeUsageRow[],
): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE session (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    agent TEXT
  );
  CREATE TABLE message (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    time_created INTEGER NOT NULL,
    data TEXT NOT NULL
  )`);
  const sessionStatement = db.prepare(
    'INSERT INTO session (id, parent_id, agent) VALUES (@id, @parent_id, @agent)',
  );
  for (const session of sessions)
    sessionStatement.run({
      parent_id: null,
      agent: null,
      ...session,
    });
  const usageStatement = db.prepare(
    'INSERT INTO message (session_id, time_created, data) VALUES (@session_id, @time_created, @data)',
  );
  for (const row of usageRows)
    usageStatement.run({
      session_id: row.session_id,
      time_created: 0,
      data: JSON.stringify({
        role: 'assistant',
        providerID: row.providerID,
        modelID: row.modelID,
        tokens: {
          input: row.input ?? 0,
          output: row.output ?? 0,
          cache: { read: row.cacheRead ?? 0, write: row.cacheWrite ?? 0 },
        },
      }),
    });
  db.close();
}

// Kept well below vitest's 60s testTimeout (vitest.config.ts) so a never-met
// condition rejects with the clear message below instead of the harness killing
// the test with an opaque timeout.
export const DEFAULT_WAITFOR_TIMEOUT_MS = 15_000;

export async function waitFor<T>(
  fn: () => Promise<T | undefined | false>,
  { timeoutMs = DEFAULT_WAITFOR_TIMEOUT_MS, intervalMs = 25 } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await fn();
    if (result !== undefined && result !== false) return result;
    if (Date.now() > deadline) throw new Error('waitFor: condition not met in time');
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export async function waitForTaskDone(server: TestServer, taskId: number): Promise<void> {
  await waitFor(async () => {
    const { body } = await server.api('GET', `/api/tasks/${taskId}`);
    if (body.state === 'escalated') {
      throw new Error(`Task ${taskId} escalated before reaching done: ${body.escalationReason}`);
    }
    return body.state === 'done';
  });
}

export async function waitForCleanupSteps(server: TestServer, taskId: number): Promise<{ cleanupIds: string[]; steps: { stepId: string; outcome: string | null }[] }> {
  return waitFor(async () => {
    const { body } = await server.api('GET', `/api/tasks/${taskId}/workflow-steps`);
    return body.cleanupIds.every((id: string) => body.steps.some((s: { stepId: string; outcome: string | null }) => s.stepId === id && s.outcome !== null)) ? body : undefined;
  });
}

/** Removes a directory a just-killed Harness may still be writing to. rmSync's own maxRetries never rescans, so one late file defeats it. */
export async function removeDir(dir: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

export interface FirehoseClient {
  messages: any[];
  send: (message: unknown) => void;
  close: () => void;
}

/**
 * Open a firehose WebSocket and resolve only once the server has sent its first
 * message. The server registers all its bus subscriptions and *then* sends an
 * initial `host_load` (see server/ws.ts), so the first message proves the
 * subscriptions are live. Resolving on the socket's `open` event instead races:
 * `open` fires as soon as the handshake completes, but the server handler still
 * has an `await` (auth) before it subscribes — so a bus event emitted right
 * after `open` can be missed entirely. That missed-emit race is the root of the
 * flaky firehose tests; gating on the first message removes it.
 */
export async function connectFirehose(server: TestServer, token: string = server.sessionToken): Promise<FirehoseClient> {
  const ws = new WebSocket(`${server.baseUrl.replace('http', 'ws')}/api/ws`, [token]);
  const messages: any[] = [];
  ws.addEventListener('message', (ev) => messages.push(JSON.parse(String(ev.data))));
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('message', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket failed to open')));
  });
  return { messages, send: (message) => ws.send(JSON.stringify(message)), close: () => ws.close() };
}

export const TEST_PASSWORD = 'test-password';

export interface TestServer {
  baseUrl: string;
  dataDir: string;
  app: App;
  /** Sets the pre-workflow settings the test's migrated workflows are planned from. */
  legacy: LegacyExecutionControl;
  /** Session token, usable as the WebSocket subprotocol for `/api/ws` connections. */
  sessionToken: string;
  /** Authenticated JSON fetch helper: returns { status, body } without throwing. */
  api: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
  /** Same, but sends no credentials. */
  anonApi: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
  close: () => Promise<void>;
}

/**
 * Start a native Run and capture the value of env vars injected into the harness
 * (e.g. the raw attempt-scoped `HARMONIC_API_KEY`). The stub writes the requested
 * env to a file this reads. Defaults to `exit:'hang'`
 * so the Run (and its Attempt Key) stay live while the caller asserts on the token.
 */
export async function captureRunEnv(
  server: TestServer,
  envKeys: string[],
  { exit = 'hang' }: { exit?: 'clean' | 'hang' } = {},
): Promise<{ taskId: number; attemptId: number; env: Record<string, string | null> }> {
  const echoEnvFile = join(mkdtempSync(join(tmpdir(), 'harmonic-echo-')), 'env.json');
  const created = await server.api('POST', '/api/tasks', {
    prompt: JSON.stringify({ echoEnv: envKeys, echoEnvFile, exit }),
  });
  const started = await server.api('POST', `/api/tasks/${created.body.id}/run`);
  const env = await waitFor(async () => (existsSync(echoEnvFile) ? JSON.parse(readFileSync(echoEnvFile, 'utf8')) : undefined));
  return { taskId: created.body.id as number, attemptId: started.body.id as number, env };
}

let dbTemplatePath: string | undefined;
export async function migratedDbTemplate(): Promise<string> {
  if (!dbTemplatePath) {
    const dir = mkdtempSync(join(tmpdir(), 'harmonic-db-template-'));
    const handle = await openAsyncDb(dir);
    await handle.close();
    dbTemplatePath = join(dir, 'harmonic.db');
  }
  return dbTemplatePath;
}

let cachedAuthValue: string | undefined;
function testPasswordSettingsValue(): string {
  if (!cachedAuthValue) {
    const salt = randomBytes(16).toString('hex');
    cachedAuthValue = JSON.stringify({ salt, hash: scryptSync(TEST_PASSWORD, salt, 64).toString('hex') });
  }
  return cachedAuthValue;
}

const VERIFIER_OVERLAY_KEY = /^(task|epic)(Pre|Post)Merge(Commands|Critics)$/;

export interface LegacyExecutionControl {
  setWorkspace(workspaceId: number, patch: { [K in keyof LegacyWorkspacePatch]?: LegacyWorkspacePatch[K] | null }): Promise<void>;
}

function legacySettingsOf(global: LegacyGlobalPatch, workspaces: ReadonlyMap<number, LegacyWorkspacePatch>): LegacySettings {
  return {
    global: parseLegacyGlobal(withDefaultTimeouts(global)),
    workspaces: new Map([...workspaces].map(([id, patch]) => [id, parseLegacyWorkspace(withDefaultTimeouts(patch))])),
  };
}

function withDefaultTimeouts<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withDefaultTimeouts) as T;
  if (value === null || typeof value !== 'object') return value;
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'timeoutSeconds' && typeof entry === 'number') copy[key] = 'command' in value ? 600 : 300;
    else if (VERIFIER_OVERLAY_KEY.test(key) && typeof entry === 'string') copy[key] = JSON.stringify(withDefaultTimeouts(JSON.parse(entry)));
    else copy[key] = withDefaultTimeouts(entry);
  }
  return copy as T;
}

/** Settings changed after boot re-plan the migrated workflows, as the first-boot migration would have planned them. */
function replanWorkflowsOnSettingsChange(app: App, legacyGlobal: LegacyGlobalPatch): LegacyExecutionControl {
  const legacyWorkspaces = new Map<number, LegacyWorkspacePatch>();
  const store = app.ctx.settingsStore;
  const prompts = (app.ctx.runner as unknown as { promptLibrary: PromptLibrary }).promptLibrary;
  const updateGlobal = store.updateGlobal.bind(store);
  const setOverrides = store.setOverrides.bind(store);
  const replan = async (): Promise<void> => {
    const rows = await app.ctx.workspaces.list();
    const plan = await planSettingsMigration({ config: withDefaultTimeouts(store.getGlobal()), legacy: legacySettingsOf(legacyGlobal, legacyWorkspaces), retired: store.getRetired(), workspaces: withDefaultTimeouts(rows), promptText: (code) => prompts.operatorText(code) });
    for (const entry of plan.prompts) {
      if (prompts.operatorText(entry.code) === entry.text) continue;
      if (prompts.hasOperatorEntry(entry.code)) await prompts.update(entry.code, entry.description, entry.text);
      else await prompts.create(entry.code, entry.description, entry.text);
    }
    for (const workflow of plan.workflows) {
      const existing = app.ctx.workflows.list().find((entry) => entry.name === workflow.name);
      if (existing?.text !== workflow.text) await app.ctx.workflows.save(workflow.name, workflow.text);
    }
    const planned = new Map(plan.workspaceWorkflows.map((entry) => [entry.workspaceId, entry.workflow]));
    for (const row of rows) {
      const current = store.getOverrides(row.id).workflow;
      const wanted = planned.get(row.id) ?? null;
      if (wanted !== null ? current !== wanted : current?.startsWith('migrated-')) await setOverrides(row.id, { workflow: wanted });
    }
  };
  store.updateGlobal = async (patch) => {
    const config = await updateGlobal(patch);
    await replan();
    return config;
  };
  store.setOverrides = async (workspaceId, patch) => {
    await setOverrides(workspaceId, patch);
    await replan();
  };
  return {
    setWorkspace: async (workspaceId, patch) => {
      const next: Record<string, unknown> = { ...legacyWorkspaces.get(workspaceId) };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      legacyWorkspaces.set(workspaceId, next as LegacyWorkspacePatch);
      await replan();
    },
  };
}

/** Runner options carrying the workflows the first-boot migration would write for `config`, so a directly-built Runner runs the pipeline those settings describe. */
export async function migratedWorkflowOptions(config: AppConfig, dir: string, legacy: LegacyGlobalPatch = {}): Promise<{ config: AppConfig; promptLibrary: PromptLibrary; workflows: { library: WorkflowLibrary } }> {
  const promptLibrary = new PromptLibrary(dir);
  await promptLibrary.load();
  const library = new WorkflowLibrary(dir);
  await library.load();
  promptLibrary.attachWorkflows(library);
  const plan = await planSettingsMigration({ config: withDefaultTimeouts(config), legacy: legacySettingsOf(legacy, new Map()), retired: NO_RETIRED, workspaces: [], promptText: (code) => promptLibrary.operatorText(code) });
  for (const entry of plan.prompts) await promptLibrary.create(entry.code, entry.description, entry.text);
  for (const workflow of plan.workflows) await library.save(workflow.name, workflow.text);
  return { config: { ...config, defaults: { ...config.defaults, workflow: plan.globalWorkflow } }, promptLibrary, workflows: { library } };
}

export async function startServer(
  legacyConfigOverrides?: LegacyConfigOverrides,
  opts: {
    dataDir?: string;
    password?: string;
    /** Test-only Runner cadence overrides, forwarded to `buildApp`. */
    runnerTuning?: { spendGuardrail?: { pollMs?: number; graceMs?: number } } | undefined;
    /** Test-only agent-critic drive override, forwarded to `buildApp`. */
    criticDrive?: CriticHarnessDrive | undefined;
    scheduledJobRegistrations?: ScheduledJobRegistration[] | undefined;
    /** Test-only metrics-summary Scheduler Job wiring, forwarded to `buildApp`. */
    metricsSummary?: { intervalMs: number; flush: () => Promise<void> } | undefined;
    distributionMode?: DistributionMode | undefined;
    updateCheckPublished?: (() => Promise<readonly string[]>) | undefined;
    version?: string | undefined;
    onUpgradeIdle?: ((version: string) => Promise<void> | void) | undefined;
    migrationRequired?: boolean | undefined;
    installMode?: Parameters<typeof buildApp>[0]['installMode'];
    guardMissing?: boolean | undefined;
    corsOrigins?: CorsPolicy | undefined;
    kubernetesClientFactory?: Parameters<typeof buildApp>[0]['kubernetesClientFactory'];
    podApiFactory?: Parameters<typeof buildApp>[0]['podApiFactory'];
  } = {},
): Promise<TestServer> {
  const { config: configOverrides, legacy: legacyGlobal } = splitLegacyConfig(legacyConfigOverrides);
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'harmonic-test-'));
  const fastAuth = opts.password === undefined;
  if (Object.keys(legacyGlobal).length > 0) {
    mkdirSync(dataDir, { recursive: true });
    const path = join(dataDir, 'settings.yaml');
    const stored = existsSync(path) ? (parse(readFileSync(path, 'utf8')) as { global?: unknown; workspaces?: unknown }) : {};
    writeFileSync(path, stringify({ ...stored, global: withLegacyGlobal(stored.global, pickLegacyGlobal(legacyGlobal)), workspaces: stored.workspaces ?? {} }));
  }
  if (!existsSync(join(dataDir, 'harmonic.db'))) {
    mkdirSync(dataDir, { recursive: true });
    copyFileSync(await migratedDbTemplate(), join(dataDir, 'harmonic.db'));
  }
  const app = await buildApp({
    dataDir,
    configOverrides,
    password: fastAuth ? undefined : opts.password,
    runnerTuning: opts.runnerTuning,
    criticDrive: opts.criticDrive,
    scheduledJobRegistrations: opts.scheduledJobRegistrations,
    metricsSummary: opts.metricsSummary,
    distributionMode: opts.distributionMode,
    updateCheckPublished: opts.updateCheckPublished,
    version: opts.version,
    onUpgradeIdle: opts.onUpgradeIdle,
    migrationRequired: opts.migrationRequired,
    installMode: opts.installMode,
    guardMissing: opts.guardMissing,
    corsOrigins: opts.corsOrigins,
    kubernetesClientFactory: opts.kubernetesClientFactory,
    podApiFactory: opts.podApiFactory,
    // Heavy synchronous test setup can trip the event-loop stall monitor.
    reliabilityTuning: { eventLoop: { enabled: false } },
  });
  // Production boot seeds no Workspace (first-run onboarding adds the first one),
  // but most API tests assume one exists. Seed a throwaway Default on a temp dir
  // so no test ever operates on the developer's real checkout.
  const workspaceDir = mkdtempSync(join(tmpdir(), 'harmonic-workdir-'));
  const now = Date.now();
  await app.ctx.asyncDb.write((d) =>
    d.insert(workspaces).values({ name: 'Default', workingDir: workspaceDir, createdAt: now, updatedAt: now }).run(),
  );
  const legacy = replanWorkflowsOnSettingsChange(app, legacyGlobal);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const request =
    (headers: Record<string, string>) => async (method: string, path: string, body?: unknown) => {
      const res = await fetch(baseUrl + path, {
        method,
        headers: {
          ...headers,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };

  const anonApi = request({});
  let sessionToken: string;
  if (fastAuth) {
    const value = testPasswordSettingsValue();
    await app.ctx.asyncDb.write((d) =>
      d.insert(settings).values({ key: 'auth', value }).onConflictDoUpdate({ target: settings.key, set: { value } }).run(),
    );
    sessionToken = app.ctx.auth.createSession();
  } else {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: opts.password }),
    });
    const cookie = login.headers.get('set-cookie') ?? '';
    sessionToken = cookie.match(/harmonic_session=([^;]+)/)?.[1] ?? '';
  }
  const api = request({ cookie: `harmonic_session=${sessionToken}` });

  return {
    baseUrl,
    dataDir,
    app,
    legacy,
    sessionToken,
    api,
    anonApi,
    close: async () => {
      await app.close();
      await removeDir(dataDir);
      await removeDir(workspaceDir);
    },
  };
}

export const testSpawnProcessGroup: SpawnProcessGroup = (command, args, options) => {
  const child = spawn(command, args, { ...options, detached: true });
  child.once('exit', () => { if (child.pid !== undefined) signalProcessGroup(child.pid, 'SIGKILL'); });
  return child;
};

export function executionPlumbing() {
  return {
    fireAndForget: new BackgroundWork().fireAndForget,
    spawnProcessGroup: testSpawnProcessGroup,
    commandSpawn: createChildProcessSpawn(testSpawnProcessGroup),
    criticDrive: createAcpCriticDrive(testSpawnProcessGroup),
  };
}

/** The Attempt row with `prompt` filled from the Archive's latest Resolved Prompt for its implementation step (the latest one containing `containing`, when given) — the DB no longer stores prompts (ADR-0047 s5). */
export async function withArchivedPrompt<T extends { taskId: number | null; number: number; prompt: string | null } | undefined>(server: TestServer, run: T, containing?: string): Promise<T extends undefined ? undefined : NonNullable<T>> {
  if (!run || run.taskId === null) return run as never;
  const task = await server.app.ctx.tasks.get(run.taskId);
  const stepRuns = await new WorkflowStepRunStore(server.app.ctx.asyncDb).listForAttempt((run as unknown as { id: number }).id);
  const prompts: string[] = [];
  for (const step of stepRuns.filter((row) => row.action === 'agent')) {
    const locator = `steps/${step.attempt ?? '_'}-${safeSegment(step.stepId)}-${step.id}/prompt.md`;
    prompts.push(...((await server.app.ctx.archive.readArchivedPromptSegments(task, run.number, locator)) ?? []));
  }
  return { ...run, prompt: (containing === undefined ? prompts?.at(-1) : prompts?.findLast((prompt) => prompt.includes(containing))) ?? null } as never;
}

/** Wraps a 2-space-indented `steps:` list body in a single-pass `attempts:` block, so fixtures keep one-pass behaviour. */
export const inBlock = (steps: string, max = 1): string => `  - attempts:\n      max: ${max}\n      steps:\n${steps.replace(/^(?=.)/gm, '      ')}`;
