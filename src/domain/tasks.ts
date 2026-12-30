import type { VarRecord } from './workflow-vars.js';
import { trackerRef, type TrackerRef } from '../tracker/adapter.js';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, isNotNull, isNull, notInArray, or, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { AsyncDbHandle } from '../db/async.js';
import {
  tasks,
  taskDependencies,
  taskChannels,
  attempts,
  sessions,
  settings,
  trackerDismissals,
  trackerContainers,
  epics,
  TASK_STATES,
  type TaskRow,
  type RawTaskRow,
  type TaskRepo,
  type TaskExecution,
  type WorkflowChosen,
  type TaskState,
  type WorkspaceRow,
  type TrackerFacts,
  type TrackerContainerRow,
  type StoredEpicKind,
  type EpicLifecycleState,
  type EpicRow,
} from '../db/schema.js';
import { resolveWorkspace } from './workspaces.js';
import { modelChoiceRefusal } from './model-catalog.js';
import { defaultRoute, routeApplies, RoutingService, type RoutingScope } from './routing.js';
import { resolveScoped } from './setting-override.js';
import { harnessConfig } from './route.js';
import { isModelOptionDefined, type ModelOptionOverride, resolveClassifierSettings } from './model-options.js';
import type { EscalationCause, TaskRouting } from './task-routing.js';
import { ISOLATION_MODES, PRIORITIES, modelOptionIssues, modelOptionSchema, type AppConfig } from '../config.js';
import { HARNESS_IDS } from './harness.js';
import { DomainError } from './errors.js';
import { logger } from '../logger.js';
import { decideTaskDeletion, type DeletionDecision } from './task-deletion.js';
import { deleteAttemptsAndChildrenAsync } from './attempt-cascade.js';
import { forEachYielding } from '../reliability/yield.js';
import { orderEligibleWorkYielding } from './work-ordering.js';
import { mirroredAgentEligible } from './agent-workable.js';
import { DEFAULT_TRIAGE_LABELS, loadTriageLabels, storedTriageLabels, type TriageLabels } from '../tracker/triage-labels.js';
import { withTaskLock } from './task-lock.js';
import type { StoredEpicRecord } from './epic-derivation.js';
import { TaskBlockerGraph } from './task-blocker-graph.js';
import { EpicMergeEventStore } from './epic-merge-events.js';
import { EpicHoldIndexCache } from './epic-hold-cache.js';
import { hasEpicKindBlockers, namesEpicBlocker, unsatisfiedEpicBlockers, type EpicBlocker, type EpicHoldIndex } from './epic-hold.js';
import { TaskMirror, type MirrorInput } from './task-mirror.js';
import { WorkContextQueue } from './work-context-queue.js';
export type { MirrorInput } from './task-mirror.js';

export const createTaskInputSchema = z.object({
  prompt: z.string().min(1, 'prompt is required').meta({ example: 'Add rate limiting to POST /api/tasks' }),
  /** The owning Workspace; defaults to the earliest-created Workspace when omitted. */
  workspaceId: z.number().int().positive().optional().meta({ example: 1 }),
  harness: z.enum(HARNESS_IDS).optional().meta({ example: 'claude' }),
  model: z.string().min(1).optional().meta({ example: 'sonnet-5' }),
  workingDir: z.string().min(1).optional().meta({ example: '/home/dev/harmonic' }),
  isolationMode: z.enum(ISOLATION_MODES).optional().meta({ example: 'worktree' }),
  priority: z.enum(PRIORITIES).optional().meta({ example: 'normal' }),
  conflictResolveTurns: z.number().int().min(0).optional().meta({ example: 2 }),
  state: z.enum(['draft', 'ready']).optional().meta({ example: 'ready' }),
  dependsOn: z.array(z.number().int().positive()).optional().meta({ example: [4818] }),
  /** Explicit base branch a worktree is cut from and merges back onto.
   * Omitted ⇒ resolves at spawn to the working dir's current branch. Not an
   * inheritable default: it never resolves against a Workspace/global value. */
  baseBranch: z.string().min(1).optional().meta({ example: 'integration/epic-42' }),
  /** A Workflow Library name; the Ticket runs it, pinned to the current version when it starts working. */
  workflow: z.string().min(1).optional().meta({ example: 'implement' }),
});
export type CreateTaskInput = z.infer<typeof createTaskInputSchema>;

const modelOptionOverrideSchema = modelOptionSchema.pick({ id: true, harness: true, model: true });

export const updateTaskInputSchema = createTaskInputSchema
  .omit({ state: true, dependsOn: true, workspaceId: true, workflow: true })
  .partial()
  .extend({
    harness: createTaskInputSchema.shape.harness.nullable(),
    model: createTaskInputSchema.shape.model.nullable(),
    isolationMode: createTaskInputSchema.shape.isolationMode.nullable(),
    priority: createTaskInputSchema.shape.priority.nullable(),
    conflictResolveTurns: createTaskInputSchema.shape.conflictResolveTurns.nullable(),
    baseBranch: createTaskInputSchema.shape.baseBranch.nullable(),
    /** Replaces the Ticket's Model Option overrides; each changes only the Harness/Model of a code defined in the Workspace or globally. */
    modelOptionOverrides: z.array(modelOptionOverrideSchema).optional().meta({ example: [{ id: 'cheap-fix', harness: 'claude', model: 'claude-haiku-5-5' }] }),
  });
export type UpdateTaskInput = z.infer<typeof updateTaskInputSchema>;

/** The inheritable Task defaults as stored (raw): `null` ⇒ inherit. */
export interface TaskOverrides {
  harness: string | null;
  model: string | null;
  isolationMode: string | null;
  priority: string | null;
  conflictResolveTurns: number | null;
}

function csvEnum<T extends string>(values: readonly T[], example: string) {
  return z
    .string()
    .meta({ example })
    .transform((raw, ctx) => {
      const parts = [...new Set(raw.split(',').map((v) => v.trim()).filter(Boolean))];
      for (const p of parts) {
        if (!(values as readonly string[]).includes(p)) {
          ctx.addIssue({ code: 'custom', message: `Invalid value: ${p}` });
          return z.NEVER;
        }
      }
      return parts as T[];
    })
    .optional();
}

export const taskListQuerySchema = z.object({
  workspaceId: z.coerce.number().int().positive().optional().meta({ example: 1 }),
  /** Multi-select state filter (`draft,ready`), or the `open` shortcut that
   * excludes closed Tasks for the board poll; omitting it returns every Task. */
  state: z
    .string()
    .meta({ example: 'working' })
    .transform((raw, ctx) => {
      if (raw === 'open') return 'open' as const;
      const parts = [...new Set(raw.split(',').map((v) => v.trim()).filter(Boolean))];
      for (const p of parts) {
        if (!(TASK_STATES as readonly string[]).includes(p)) {
          ctx.addIssue({ code: 'custom', message: `Invalid state: ${p}` });
          return z.NEVER;
        }
      }
      return parts as TaskState[];
    })
    .optional(),
  harness: csvEnum(HARNESS_IDS, 'claude'),
  priority: csvEnum(PRIORITIES, 'high'),
  /** An Epic's children: the tasks whose `trackerParent` is this Epic ref.
   * Pair with `workspaceId` to scope a ref that overlaps across repos. */
  parent: z.string().min(1).optional().meta({ example: 42 }),
  /** Server-side search: case-insensitive substring over the prompt and (for
   * mirrored Tasks) the tracker title. Blank/whitespace matches every Task. */
  q: z.string().optional().meta({ example: 'rate limiting' }),
  sortBy: z.enum(['createdAt', 'updatedAt', 'priority', 'cost']).optional().meta({ example: 'createdAt' }),
  order: z.enum(['asc', 'desc']).optional().meta({ example: 'desc' }),
});
/** The task-list query as the domain consumes it. The HTTP layer parses the
 * multi-select filters to arrays (see {@link taskListQuerySchema}), but internal
 * callers pass a single value — so each filter accepts either. */
export interface TaskListQuery {
  workspaceId?: number | undefined;
  /** A state list, or the `open` shortcut (every non-terminal state). */
  state?: 'open' | TaskState | TaskState[] | undefined;
  harness?: string | string[] | undefined;
  priority?: string | string[] | undefined;
  /** An Epic's children: Tasks whose `trackerParent` is this Epic ref. */
  parent?: string | undefined;
  q?: string | undefined;
  sortBy?: 'createdAt' | 'updatedAt' | 'priority' | 'cost' | undefined;
  order?: 'asc' | 'desc' | undefined;
}

function filterList<T>(v: T | T[] | undefined): T[] {
  return v == null ? [] : Array.isArray(v) ? v : [v];
}

/** The list sort comparator (ascending; callers apply the requested direction).
 * `priority` ranks high→low then breaks ties by creation; every other key (Cost
 * is handled by the caller) falls back to creation, then id. */
export function compareListRows(
  sortBy: string,
  a: { priority: string; createdAt: number; updatedAt: number; id?: number },
  b: { priority: string; createdAt: number; updatedAt: number; id?: number },
): number {
  const rank: Record<string, number> = { high: 0, normal: 1, low: 2 };
  return sortBy === 'priority'
    ? (rank[a.priority] ?? 1) - (rank[b.priority] ?? 1) || a.createdAt - b.createdAt
    : sortBy === 'updatedAt'
      ? a.updatedAt - b.updatedAt || (a.id ?? 0) - (b.id ?? 0)
      : a.createdAt - b.createdAt || (a.id ?? 0) - (b.id ?? 0);
}

/** A task plus its dependency context, as the API serves it. */
export interface TaskWithDeps extends TaskRow {
  dependsOn: number[];
  dependents: number[];
  /** A blocker is escalated or cancelled — the ticket will not unblock on its own. */
  blockedOnFailed: boolean;
  /** Number of blocker edges whose blocker has not completed. */
  openBlockerCount: number;
  epicBlockers: EpicBlocker[];
  /** A ticket the Auto-Runner may work: opt-in label (when mirrored) and no open Blockers. */
  agentWorkable: boolean;
  /** A mirrored ticket Harmonic never works (no opt-in label, an Epic container, a
   * human wayfinder kind) — visible because it can block others. Independent of
   * blockers, unlike `agentWorkable`. */
  humanOnly: boolean;
  /** This ticket is an Epic container: some other mirrored ticket names it as its
   * parent. Lets list surfaces mark and link an Epic, including closed ones. */
  isEpic: boolean;
  /** The inheritable defaults as stored (`null` ⇒ inherited): lets the editor tell an
   * inherited field from a pinned one, since the row's own fields are resolved. */
  overrides: TaskOverrides;
  routing: TaskRouting | null;
  /** The Workspace's Route Classifier is on; lets the API tell "operator setting won" from "never consulted". */
  classifierEnabled: boolean;
}

/** A scheduler candidate with its unfinished local dependency ids. */
export interface OrderedEligibleTask extends TaskRow {
  blockedBy: number[];
}

const EDITABLE_STATES: TaskState[] = ['draft', 'ready'];
const CANCELLABLE_STATES: TaskState[] = ['draft', 'ready', 'working', 'paused', 'escalated'];
const TERMINAL_STATES: TaskState[] = ['done', 'cancelled'];
const IN_FLIGHT_STATES: readonly TaskState[] = ['working', 'paused'];

/**
 * The whole legal Task lifecycle (ADR-0020). Terminal `done` has no outgoing
 * edge; `cancelled` reopens only to `ready` (via `uncancel`). `ready → done` is
 * the reconcile-only edge for a merge that settled its Attempt before the Task
 * reached `done`. A same-state write is an idempotent no-op (e.g. re-escalating
 * to refresh the reason), not a transition, so it is always allowed.
 * `escalated → working` is the operator-Accept step-advance (ADR-0038): the
 * ticket runs the remaining pipeline live before settling back to `done` or
 * `escalated`.
 */
const LEGAL_TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  draft: ['ready', 'cancelled'],
  ready: ['working', 'escalated', 'done', 'cancelled'],
  working: ['ready', 'paused', 'escalated', 'done', 'cancelled'],
  paused: ['working', 'cancelled'],
  escalated: ['ready', 'working', 'done', 'cancelled'],
  done: [],
  cancelled: ['ready'],
};

function assertTaskTransition(id: number, from: TaskState, to: TaskState): void {
  if (from === to) return;
  if (!LEGAL_TRANSITIONS[from].includes(to)) {
    throw new DomainError('invalid_state', `task ${id}: illegal transition ${from} → ${to}`);
  }
}

export type TaskNotification = 'task.created' | 'run.started' | 'task.escalated' | 'task.done';

const STATE_NOTIFICATIONS: Partial<Record<TaskState, TaskNotification>> = {
  working: 'run.started',
  escalated: 'task.escalated',
  done: 'task.done',
};

function trackerFactColumns(facts: TrackerFacts) {
  return {
    trackerState: facts.state,
    trackerParent: facts.parent,
    trackerBlockedBy: facts.blockedBy,
    trackerLabels: facts.labels,
    trackerTitle: facts.title,
    trackerBody: facts.body,
    trackerUrl: facts.url,
    trackerCreatedAt: facts.createdAt,
  };
}

type TriageLabelsByWorkspace = ReadonlyMap<number, TriageLabels>;

/** What the workflow classifier left on a Ticket: its reason (or abstention cause) and the JSON of its routing Usage and Cost. */
export interface WorkflowClassifierRecord {
  reason: string | null;
  routingUsage: string | null;
  routingCost: string | null;
}
export const NO_CLASSIFIER: WorkflowClassifierRecord = { reason: null, routingUsage: null, routingCost: null };

export class TaskService {
  private readonly blockerGraph: TaskBlockerGraph;
  private readonly mirror: TaskMirror;
  private readonly epicHold: EpicHoldIndexCache;
  readonly routing: RoutingService;
  readonly workContexts: WorkContextQueue;
  private beforeDelete: (task: TaskRow) => Promise<void> = async () => {};

  constructor(
    private readonly db: AsyncDbHandle,
    private readonly getConfig: () => AppConfig,
    private readonly getWorkspaces: () => Promise<WorkspaceRow[]>,
    private readonly onChanged: (task: TaskRow) => void = () => {},
    private readonly onNotify: (event: TaskNotification, task: TaskRow) => void = () => {},
    /** Fired once a Task's row is actually gone, so a live board can drop it immediately. */
    private readonly onRemoved: (id: number) => void = () => {},
    private readonly onDisposition: (disposition: 'done' | 'cancelled', task: TaskRow) => void = () => {},
  ) {
    this.epicHold = new EpicHoldIndexCache(this.db);
    this.routing = new RoutingService(this.db, this.getConfig, this.getWorkspaces);
    this.workContexts = new WorkContextQueue({ listTasks: (state) => this.list({ state }), getWorkspaces: this.getWorkspaces, recordEpicBranchStep: async (workspaceId, epicRef, step) => { await new EpicMergeEventStore(this.db).append(workspaceId, epicRef, step); } });
    this.blockerGraph = new TaskBlockerGraph(this.db, {
      get: (id) => this.get(id),
      withDeps: (task) => this.withDeps(task),
      assertOperatorEditable: (task) => this.assertOperatorEditable(task),
      cancel: (id) => this.cancel(id),
      onChanged: this.onChanged,
      editableStates: EDITABLE_STATES,
      cancellableStates: CANCELLABLE_STATES,
    });
    this.mirror = new TaskMirror(this.db, {
      resolveWorkspace: (workspaceId) => this.resolveWorkspace(workspaceId),
      changed: async (raw) => {
        const task = await this.changed(raw);
        if (task.state === 'done' && task.workspaceId !== null && task.trackerRef !== null) {
          await this.emitEpicHeldMembers(task.workspaceId, task.trackerRef);
        }
        return task;
      },
      get: (id) => this.get(id),
      clearDismissal: (workspaceId, trackerRef) => this.clearDismissal(workspaceId, trackerRef),
      removeTaskCascade: (id, tombstone) => this.removeTaskCascade(id, tombstone),
      blockerGraph: this.blockerGraph,
    });
  }

  setBeforeDelete(hook: (task: TaskRow) => Promise<void>): void {
    this.beforeDelete = hook;
  }

  private async resolveWorkspace(workspaceId?: number): Promise<WorkspaceRow> {
    return resolveWorkspace(await this.getWorkspaces(), workspaceId);
  }

  private resolveDefaults(raw: RawTaskRow, { workspace, labels }: RoutingScope) {
    const over = this.overridesOf(raw);
    const config = this.getConfig();
    const route = routeApplies(over) ? this.routing.matchRoute(raw, labels) : null;
    const target = defaultRoute(config, workspace, route, over.harness);
    return {
      harness: target.harness,
      model: over.model ?? target.model,
      isolationMode: over.isolationMode ?? resolveScoped('isolationMode', workspace.isolationMode, config.defaults.isolationMode),
      priority: over.priority ?? resolveScoped('priority', workspace.priority, config.defaults.priority),
      conflictResolveTurns: over.conflictResolveTurns ?? resolveScoped('conflictResolveTurns', workspace.conflictResolveTurns, config.defaults.conflictResolveTurns),
    };
  }

  /** A mirrored Attempt in flight keeps the Harness/Model it started with; relabelling applies from the next Attempt. */
  private isRoutePinned(raw: RawTaskRow): boolean {
    return IN_FLIGHT_STATES.includes(raw.state) && routeApplies(raw);
  }

  private async runningRoutes(taskIds: readonly number[]): Promise<Map<number, { harness: string; model: string }>> {
    const rows = await this.db.read((db) =>
      db
        .select({ taskId: attempts.taskId, harness: attempts.harness, model: attempts.model })
        .from(attempts)
        .where(and(inArray(attempts.taskId, [...taskIds]), eq(attempts.state, 'running')))
        .orderBy(desc(attempts.number))
        .all(),
    );
    const routes = new Map<number, { harness: string; model: string }>();
    await forEachYielding(rows, (row) => {
      if (row.taskId !== null && row.harness && row.model !== null && !routes.has(row.taskId)) routes.set(row.taskId, { harness: row.harness, model: row.model });
    });
    return routes;
  }

  private async resolveRows(raws: readonly RawTaskRow[], scopeOf: (workspaceId: number | null) => RoutingScope): Promise<TaskRow[]> {
    const rows: TaskRow[] = [];
    const pinned: number[] = [];
    await forEachYielding(raws, (raw) => {
      const scope = scopeOf(raw.workspaceId);
      rows.push({ ...raw, ...this.resolveDefaults(raw, scope) });
      if (this.isRoutePinned(raw)) pinned.push(raw.id);
    });
    if (pinned.length === 0) return rows;
    const routes = await this.runningRoutes(pinned);
    const result: TaskRow[] = [];
    await forEachYielding(rows, (row) => {
      const route = routes.get(row.id);
      result.push(route ? { ...row, ...route } : row);
    });
    return result;
  }

  private async resolve(raw: RawTaskRow): Promise<TaskRow> {
    const scope = await this.routing.scopeFor(raw.workspaceId);
    const task: TaskRow = { ...raw, ...this.resolveDefaults(raw, scope) };
    if (!this.isRoutePinned(raw)) return task;
    const route = (await this.runningRoutes([raw.id])).get(raw.id);
    return route ? { ...task, ...route } : task;
  }

  private overridesOf(raw: RawTaskRow): TaskOverrides {
    return {
      harness: raw.harness,
      model: raw.model,
      isolationMode: raw.isolationMode,
      priority: raw.priority,
      conflictResolveTurns: raw.conflictResolveTurns,
    };
  }

  private agentWorkable(task: TaskRow, openBlockerCount: number, containerRefs: ReadonlySet<string>, triage: TriageLabelsByWorkspace): boolean {
    return openBlockerCount === 0 && !this.humanOnly(task, containerRefs, triage);
  }

  private humanOnly(task: TaskRow, containerRefs: ReadonlySet<string>, triage: TriageLabelsByWorkspace): boolean {
    if (task.origin !== 'mirrored') return false;
    const labels = (task.workspaceId == null ? undefined : triage.get(task.workspaceId)) ?? DEFAULT_TRIAGE_LABELS;
    return !mirroredAgentEligible(task.trackerLabels ?? [], task.wayfinderType, this.isContainer(task, containerRefs), labels);
  }

  private async triageLabels(workspaceId?: number): Promise<TriageLabelsByWorkspace> {
    const byWorkspace = new Map<number, TriageLabels>();
    await forEachYielding(await this.getWorkspaces(), async (workspace) => {
      if (workspaceId !== undefined && workspace.id !== workspaceId) return;
      byWorkspace.set(workspace.id, await loadTriageLabels(workspace.workingDir, storedTriageLabels(workspace.triageLabels)));
    });
    return byWorkspace;
  }

  private isContainer(task: TaskRow, containerRefs: ReadonlySet<string>): boolean {
    return containerRefs.has(`${task.workspaceId}:${task.trackerRef}`);
  }

  private isEpic(task: TaskRow, containerRefs: ReadonlySet<string>): boolean {
    return task.trackerParent == null && this.isContainer(task, containerRefs);
  }

  private async containerRefs(workspaceId?: number): Promise<Set<string>> {
    const rows = await this.db.read((db) =>
      db
        .selectDistinct({ workspaceId: tasks.workspaceId, parent: tasks.trackerParent })
        .from(tasks)
        .where(
          workspaceId === undefined
            ? isNotNull(tasks.trackerParent)
            : and(isNotNull(tasks.trackerParent), eq(tasks.workspaceId, workspaceId)),
        )
        .all(),
    );
    return new Set(rows.map((row) => `${row.workspaceId}:${row.parent}`));
  }

  async epicHasEpicBlockers(workspaceId: number, epicRef: TrackerRef): Promise<boolean> {
    return hasEpicKindBlockers(workspaceId, epicRef, await this.epicHold.index(workspaceId));
  }

  private epicBlockersOf(task: TaskRow, index: EpicHoldIndex): EpicBlocker[] {
    if (task.origin !== 'mirrored' || task.workspaceId == null || task.trackerParent == null) return [];
    return unsatisfiedEpicBlockers(task.workspaceId, task.trackerParent, index);
  }

  private async emitEpicHeldMembers(workspaceId: number, blockerRef: TrackerRef): Promise<void> {
    try {
      const index = await this.epicHold.index(workspaceId);
      const members = await this.db.read((db) =>
        db
          .select()
          .from(tasks)
          .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.origin, 'mirrored'), isNotNull(tasks.trackerParent), notInArray(tasks.state, TERMINAL_STATES)))
          .all(),
      );
      await forEachYielding(members, async (raw) => {
        if (!namesEpicBlocker(workspaceId, raw.trackerParent, blockerRef, index)) return;
        this.onChanged(await this.resolve(raw));
      });
    } catch (error) {
      logger.warn('could not notify Members held by a cleared blocker', { workspaceId, blockerRef, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async getRaw(id: number): Promise<RawTaskRow> {
    const row = await this.db.read((db) => db.select().from(tasks).where(eq(tasks.id, id)).get());
    if (!row) throw new DomainError('not_found', `task ${id} not found`);
    return row;
  }

  private async changed(raw: RawTaskRow): Promise<TaskRow> {
    const task = await this.resolve(raw);
    this.onChanged(task);
    return task;
  }

  private assertHarnessConfigured(harness: string | null | undefined): void {
    const config = this.getConfig();
    if (harness && !harnessConfig(config, harness)) {
      throw new DomainError('validation', `harness '${harness}' is not configured`);
    }
  }

  private assertModelSelectable({ harness, model }: { harness: string; model: string }): void {
    const refusal = modelChoiceRefusal(this.getConfig().harnesses, harness, model);
    if (refusal) throw new DomainError('validation', `model: ${refusal}`);
  }

  private async assertModelOptionOverrides(task: TaskRow, overrides: readonly ModelOptionOverride[]): Promise<void> {
    const config = this.getConfig();
    const workspace = await this.resolveWorkspace(task.workspaceId ?? undefined);
    const seen = new Set<string>();
    overrides.forEach((override, index) => {
      if (seen.has(override.id)) throw new DomainError('validation', `modelOptionOverrides.${index}.id: model option code '${override.id}' is listed twice`);
      seen.add(override.id);
      if (!isModelOptionDefined(override.id, workspace, config)) {
        throw new DomainError('validation', `modelOptionOverrides.${index}.id: model option code '${override.id}' is not defined in this Workspace or globally`);
      }
    });
    const [first] = modelOptionIssues(overrides.map((o) => ({ ...o, description: o.id })), config.harnesses);
    if (first) throw new DomainError('validation', `modelOptionOverrides.${first.index}.${first.field}: ${first.message}`);
  }

  async create(input: CreateTaskInput): Promise<TaskRow> {
    const workspace = await this.resolveWorkspace(input.workspaceId);
    this.assertHarnessConfigured(input.harness);
    const target = defaultRoute(this.getConfig(), workspace, null, input.harness ?? null);
    this.assertModelSelectable({ harness: target.harness, model: input.model ?? target.model });
    const dependsOn = [...new Set(input.dependsOn ?? [])];
    for (const depId of dependsOn) await this.get(depId);
    const now = Date.now();
    const row = await this.db.write(async (db) => {
      const state: TaskState = input.state === 'draft' ? 'draft' : 'ready';
      const inserted = await db
        .insert(tasks)
        .values({
          prompt: input.prompt,
          workspaceId: workspace.id,
          harness: input.harness ?? null,
          model: input.model ?? null,
          isolationMode: input.isolationMode ?? null,
          priority: input.priority ?? null,
          conflictResolveTurns: input.conflictResolveTurns ?? null,
          baseBranch: input.baseBranch ?? null,
          workflowRequested: input.workflow ?? null,
          workingDir: input.workingDir ?? workspace.workingDir,
          state,
          archiveId: randomUUID(),
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      if (dependsOn.length > 0) {
        await db
          .insert(taskDependencies)
          .values(dependsOn.map((dependsOnId) => ({ taskId: inserted.id, dependsOnId })))
          .run();
      }
      return inserted;
    });
    const task = await this.resolve(row);
    this.onChanged(task);
    this.onNotify('task.created', task);
    return task;
  }

  /**
   * Upsert a mirrored Task from a tracker issue, keyed on (workspaceId,
   * trackerRef) so re-polls are idempotent. The tracker owns the issue's shape;
   * Harmonic owns execution state — a re-poll refreshes prompt/role/mapRef and
   * the persisted tracker facts but never moves a Task off `working` or
   * `escalated`. A closed ticket settles a resting Task to done. Blocked-ness
   * derives from the projected Dependency edges (see {@link reconcileMirroredDeps}).
   * Mirrored Tasks never enter draft.
   */
  async upsertMirrored(input: MirrorInput, workspaceId?: number): Promise<TaskRow> {
    return this.mirror.upsertMirrored(input, workspaceId);
  }

  /**
   * The stable id index for a local-markdown feature slug within a Workspace
   * (0, 1, 2, …). Assign-once, first-seen, and persisted, so a feature's
   * mirrored ticket numbers never shift when another feature dir is added.
   */
  mdFeatureIndex(workspaceId: number, slug: string): Promise<number> {
    const key = `md-feature-index:${workspaceId}`;
    return this.db.write(async (db) => {
      const row = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).get();
      const map: Record<string, number> = row ? JSON.parse(row.value) : {};
      const existing = map[slug];
      if (existing !== undefined) return existing;
      const index = Object.keys(map).length;
      map[slug] = index;
      const value = JSON.stringify(map);
      await db
        .insert(settings)
        .values({ key, value })
        .onConflictDoUpdate({ target: settings.key, set: { value } })
        .run();
      return index;
    });
  }

  /** Has this (workspaceId, trackerRef) been Dismissed? Consulted before
   * mirroring a ticket, so a re-poll can't resurrect a Task an operator deleted. */
  async isDismissed(workspaceId: number, trackerRef: TrackerRef): Promise<boolean> {
    const row = await this.db.read((db) =>
      db
        .select({ id: trackerDismissals.id })
        .from(trackerDismissals)
        .where(and(eq(trackerDismissals.workspaceId, workspaceId), eq(trackerDismissals.trackerRef, trackerRef)))
        .get(),
    );
    return row != null;
  }

  /** Remove any dismissal tombstone for a ref: a recognised container must never stay dismissed. */
  async clearDismissal(workspaceId: number, trackerRef: TrackerRef): Promise<void> {
    await this.db.write((db) =>
      db
        .delete(trackerDismissals)
        .where(and(eq(trackerDismissals.workspaceId, workspaceId), eq(trackerDismissals.trackerRef, trackerRef)))
        .run(),
    );
  }

  /** Replace the persisted non-Task containers for one successful tracker scan. */
  async syncTrackerContainers(
    workspaceId: number,
    containers: Array<{ trackerRef: TrackerRef; facts: TrackerFacts }>,
  ): Promise<void> {
    const refs: TrackerRef[] = [];
    await forEachYielding(containers, (container) => {
      refs.push(container.trackerRef);
    });
    await this.db.transaction(async (tx) => {
      await tx.delete(trackerContainers).where(
        refs.length === 0
          ? eq(trackerContainers.workspaceId, workspaceId)
          : and(
              eq(trackerContainers.workspaceId, workspaceId),
              notInArray(trackerContainers.trackerRef, refs),
            ),
      ).run();
      await forEachYielding(containers, async ({ trackerRef, facts }) => {
        const columns = trackerFactColumns(facts);
        await tx.insert(trackerContainers).values({ workspaceId, trackerRef, ...columns }).onConflictDoUpdate({
          target: [trackerContainers.workspaceId, trackerContainers.trackerRef],
          set: columns,
        }).run();
      });
    });
    this.epicHold.invalidate();
  }

  /**
   * Lazy-upsert the durable Epic spine for one scan: a first sighting creates
   * the row `open` with a null integration snapshot; a re-sighting refreshes
   * only `kind`, leaving `state`/`mergeCommit`/`memberRefs` untouched. Nothing
   * is deleted here; Dismiss (`removeTaskCascade`) is the sole remover.
   */
  async syncEpics(workspaceId: number, records: StoredEpicRecord[]): Promise<void> {
    await this.db.write(async (db) => {
      await forEachYielding(records, async ({ ref, kind }) => {
        await db
          .insert(epics)
          .values({ workspaceId, trackerRef: ref, kind, state: 'open' })
          .onConflictDoUpdate({ target: [epics.workspaceId, epics.trackerRef], set: { kind } })
          .run();
      });
    });
    this.epicHold.invalidate();
  }

  /** The stored Epic `kind` for a ref in a Workspace, or null when no spine row exists. */
  async epicKind(workspaceId: number, ref: TrackerRef): Promise<StoredEpicKind | null> {
    const row = await this.db.read((db) =>
      db
        .select({ kind: epics.kind })
        .from(epics)
        .where(and(eq(epics.workspaceId, workspaceId), eq(epics.trackerRef, ref)))
        .get(),
    );
    return row?.kind ?? null;
  }

  /** The stored Epic lifecycle `state` for a ref in a Workspace, or null when no spine row exists. */
  async epicState(workspaceId: number, ref: TrackerRef): Promise<EpicLifecycleState | null> {
    const row = await this.db.read((db) =>
      db
        .select({ state: epics.state })
        .from(epics)
        .where(and(eq(epics.workspaceId, workspaceId), eq(epics.trackerRef, ref)))
        .get(),
    );
    return row?.state ?? null;
  }

  /**
   * Settle a stored Epic's integration snapshot: flip `state` `open` or `integrating`→`integrated`,
   * record `mergeCommit` (null for a no-op finish where the branch already
   * matched base), and snapshot the member refs. Guarded on `state = 'open'` so
   * it is a once-only transition.
   */
  async markEpicIntegrated(
    workspaceId: number,
    trackerRef: TrackerRef,
    snapshot: { mergeCommit: string | null; memberRefs: TrackerRef[] },
  ): Promise<void> {
    await this.db.write(async (db) => {
      await db
        .update(epics)
        .set({ state: 'integrated', mergeCommit: snapshot.mergeCommit, memberRefs: snapshot.memberRefs })
        .where(and(eq(epics.workspaceId, workspaceId), eq(epics.trackerRef, trackerRef), inArray(epics.state, ['open', 'integrating'] satisfies EpicLifecycleState[])))
        .run();
    });
    this.epicHold.invalidate();
    await this.emitEpicHeldMembers(workspaceId, trackerRef);
  }

  async epicWorkflowRef(workspaceId: number, ref: TrackerRef): Promise<string | null> {
    const row = await this.db.read((db) =>
      db.select({ workflowRef: epics.workflowRef }).from(epics).where(and(eq(epics.workspaceId, workspaceId), eq(epics.trackerRef, ref))).get(),
    );
    return row?.workflowRef ?? null;
  }

  async setEpicWorkflowRef(workspaceId: number, ref: TrackerRef, workflowRef: string): Promise<void> {
    await this.db.write(async (db) => {
      await db.update(epics).set({ workflowRef }).where(and(eq(epics.workspaceId, workspaceId), eq(epics.trackerRef, ref))).run();
    });
  }

  /** Mark the durable Epic as passing through its whole-Epic verification and merge gate. */
  async markEpicIntegrating(workspaceId: number, trackerRef: TrackerRef): Promise<void> {
    await this.db.write(async (db) => {
      await db
        .update(epics)
        .set({ state: 'integrating' })
        .where(and(eq(epics.workspaceId, workspaceId), eq(epics.trackerRef, trackerRef), eq(epics.state, 'open')))
        .run();
    });
    this.epicHold.invalidate();
  }

  /** Every durable Epic spine row for a Workspace; the anchor that outlives the tracker container wipe. */
  async listStoredEpics(workspaceId: number): Promise<EpicRow[]> {
    return this.db.read((db) =>
      db.select().from(epics).where(eq(epics.workspaceId, workspaceId)).all(),
    );
  }

  async listTrackerContainers(workspaceId?: number): Promise<TrackerContainerRow[]> {
    return this.db.read((db) =>
      db.select().from(trackerContainers)
        .where(workspaceId === undefined ? undefined : eq(trackerContainers.workspaceId, workspaceId))
        .all(),
    );
  }

  async list(query: TaskListQuery = {}): Promise<TaskRow[]> {
    const filters = [
      query.workspaceId ? eq(tasks.workspaceId, query.workspaceId) : undefined,
      query.state === 'open'
        ? notInArray(tasks.state, TERMINAL_STATES)
        : filterList(query.state).length > 0
          ? inArray(tasks.state, filterList(query.state))
          : undefined,
      query.parent !== undefined ? eq(tasks.trackerParent, trackerRef(query.parent)) : undefined,
    ].filter((f) => f !== undefined);
    const [rawRows, workspaceRows] = await Promise.all([
      this.db.read((db) =>
        db
          .select()
          .from(tasks)
          .where(filters.length > 0 ? and(...filters) : undefined)
          .all(),
      ),
      this.getWorkspaces(),
    ]);
    let rows = await this.resolveRows(rawRows, this.routing.scopes(workspaceRows));
    const harnessList = filterList(query.harness);
    if (harnessList.length) rows = rows.filter((t) => harnessList.includes(t.harness));
    const priorityList = filterList(query.priority);
    if (priorityList.length) rows = rows.filter((t) => priorityList.includes(t.priority));
    if (query.sortBy) {
      const dir = query.order === 'desc' ? -1 : 1;
      rows = rows.sort((a, b) => compareListRows(query.sortBy!, a, b) * dir);
    }
    return rows;
  }

  /** The subset of `ids` whose Task is `done`, without loading full rows. */
  async doneIds(ids: readonly number[]): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const rows = await this.db.read((db) =>
      db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(inArray(tasks.id, [...ids]), eq(tasks.state, 'done')))
        .all(),
    );
    return new Set(rows.map((row) => row.id));
  }

  /** Read the active backlog and derive open blockers at pick time. */
  async orderedEligibleWork(workspaceId?: number): Promise<OrderedEligibleTask[]> {
    const rows = await this.list(workspaceId === undefined ? { state: 'ready' } : { workspaceId, state: 'ready' });
    const candidates: TaskRow[] = [];
    await forEachYielding(rows, (task) => {
      if (task.state === 'ready') candidates.push(task);
    });
    if (candidates.length === 0) return [];

    const candidateIds: number[] = [];
    await forEachYielding(candidates, (task) => {
      candidateIds.push(task.id);
    });
    const dependencyRows = await this.db.read((db) =>
      db.select().from(taskDependencies).where(inArray(taskDependencies.taskId, candidateIds)).all(),
    );
    const blockersByTaskId = new Map<number, number[]>();
    await forEachYielding(dependencyRows, (dependency) => {
      const blockerIds = blockersByTaskId.get(dependency.taskId);
      if (blockerIds) blockerIds.push(dependency.dependsOnId);
      else blockersByTaskId.set(dependency.taskId, [dependency.dependsOnId]);
    });
    const blockerIds: number[] = [];
    const seenBlockerIds = new Set<number>();
    await forEachYielding(dependencyRows, (dependency) => {
      if (!seenBlockerIds.has(dependency.dependsOnId)) {
        seenBlockerIds.add(dependency.dependsOnId);
        blockerIds.push(dependency.dependsOnId);
      }
    });
    const completedIds = await this.doneIds(blockerIds);
    const containerRefs = await this.containerRefs(workspaceId);
    const triage = await this.triageLabels(workspaceId);
    const holdIndex = await this.epicHold.index(workspaceId);
    const nodes: OrderedEligibleTask[] = [];
    await forEachYielding(candidates, (task) => {
      const blockedBy = (blockersByTaskId.get(task.id) ?? []).filter((id) => !completedIds.has(id));
      const held = this.epicBlockersOf(task, holdIndex);
      if (!this.agentWorkable(task, blockedBy.length + held.length, containerRefs, triage)) return;
      nodes.push({
        ...task,
        blockedBy,
      });
    });

    return await orderEligibleWorkYielding(nodes);
  }

  /**
   * Atomically claim a ready Task for a scheduler. A concurrent scheduler sees
   * `undefined`, so local Task state is the cross-process ownership lock.
   * Throws {@link WorkContextHeldError}, leaving the Task ready, when it must wait its turn.
   */
  async claimReady(id: number): Promise<TaskRow | undefined> {
    return this.claim(id, (task, flip) => this.workContexts.admit(task, flip));
  }

  /** Claim a ready Task only to escalate it: no agent runs, so it never waits for its Work Context. */
  async claimForEscalation(id: number): Promise<TaskRow | undefined> {
    return this.claim(id, (_task, flip) => flip());
  }

  private async claim(id: number, admit: (task: TaskRow, flip: (repos?: TaskRepo[]) => Promise<RawTaskRow | undefined>) => Promise<RawTaskRow | undefined>): Promise<TaskRow | undefined> {
    return withTaskLock(id, async () => {
      const ready = await this.db.read((db) => db.select().from(tasks).where(and(eq(tasks.id, id), eq(tasks.state, 'ready'))).get());
      if (!ready) return undefined;
      const claimed = await admit(await this.resolve(ready), (repos) =>
        this.db.write((db) =>
          db
            .update(tasks)
            .set({ state: 'working', ...(repos ? { repos } : {}), updatedAt: Date.now() })
            .where(and(eq(tasks.id, id), eq(tasks.state, 'ready')))
            .returning()
            .get(),
        ),
      );
      if (!claimed) return undefined;
      const scope = await this.routing.scopeFor(claimed.workspaceId);
      const { harness, model, ...defaults } = this.resolveDefaults(claimed, scope);
      const classified = routeApplies(claimed) && resolveClassifierSettings(scope.workspace, this.getConfig()).enabled;
      const pinned = claimed.origin === 'mirrored' || classified ? defaults : { harness, model, ...defaults };
      const row = await this.db.write((db) =>
        db
          .update(tasks)
          .set({ ...pinned, updatedAt: Date.now() })
          .where(and(eq(tasks.id, id), eq(tasks.state, 'working')))
          .returning()
          .get(),
      );
      const task = await this.resolve(row ?? claimed);
      this.onChanged(task);
      this.onNotify('run.started', task);
      return task;
    });
  }

  async pinWorkflow(id: number, ref: string, chosen: WorkflowChosen, label: string | null = null, vars: VarRecord | null = null, classifier: WorkflowClassifierRecord = NO_CLASSIFIER): Promise<TaskRow> {
    return this.writeWorkflowPin(id, ref, chosen, label, vars, classifier, isNull(tasks.workflowRef));
  }

  async repinWorkflow(id: number, ref: string, chosen: WorkflowChosen, label: string | null = null, vars: VarRecord | null = null, classifier: WorkflowClassifierRecord = NO_CLASSIFIER): Promise<TaskRow> {
    return this.writeWorkflowPin(id, ref, chosen, label, vars, classifier);
  }

  async setWorkflowVarOverrides(id: number, overrides: VarRecord | null): Promise<TaskRow> {
    return withTaskLock(id, async () => {
      const stored = overrides && Object.keys(overrides).length > 0 ? overrides : null;
      await this.db.write((db) => db.update(tasks).set({ workflowVarOverrides: stored, updatedAt: Date.now() }).where(eq(tasks.id, id)).run());
      const task = await this.get(id);
      this.onChanged(task);
      return task;
    });
  }

  private async writeWorkflowPin(id: number, ref: string, chosen: WorkflowChosen, label: string | null, vars: VarRecord | null, classifier: WorkflowClassifierRecord, unpinned?: SQL): Promise<TaskRow> {
    return withTaskLock(id, async () => {
      const row = await this.db.write((db) =>
        db
          .update(tasks)
          .set({ workflowRef: ref, workflowChosen: chosen, workflowLabel: label, workflowVars: vars, workflowReason: classifier.reason, workflowRoutingUsage: classifier.routingUsage, workflowRoutingCost: classifier.routingCost, updatedAt: Date.now() })
          .where(unpinned ? and(eq(tasks.id, id), unpinned) : eq(tasks.id, id))
          .returning()
          .get(),
      );
      const task = await this.get(id);
      if (row) this.onChanged(task);
      return task;
    });
  }

  async get(id: number): Promise<TaskRow> {
    return await this.resolve(await this.getRaw(id));
  }

  async ensureArchiveId(taskId: number): Promise<string> {
    return await this.db.write(async (db) => {
      await db.update(tasks).set({ archiveId: randomUUID() }).where(and(eq(tasks.id, taskId), isNull(tasks.archiveId))).run();
      const row = await db.select({ archiveId: tasks.archiveId }).from(tasks).where(eq(tasks.id, taskId)).get();
      if (!row?.archiveId) throw new DomainError('not_found', `task ${taskId} not found`);
      return row.archiveId;
    });
  }

  async assertExists(id: number): Promise<void> {
    await this.getRaw(id);
  }

  async update(id: number, input: UpdateTaskInput): Promise<TaskRow> {
    const task = await this.get(id);
    const keys = Object.keys(input);
    const routeOnly = keys.length > 0 && keys.every((key) => key === 'harness' || key === 'model');
    if (!EDITABLE_STATES.includes(task.state) && !(task.state === 'escalated' && routeOnly)) {
      throw new DomainError('invalid_state', `task ${id} is ${task.state}; only draft, ready, or blocked tasks can be edited`);
    }
    this.assertHarnessConfigured(input.harness);
    const { modelOptionOverrides, ...columns } = input;
    if (input.harness !== undefined || input.model !== undefined) {
      const raw = await this.getRaw(id);
      const route = {
        harness: input.harness === undefined ? raw.harness : input.harness,
        model: input.model === undefined ? raw.model : input.model,
      };
      this.assertModelSelectable(this.resolveDefaults({ ...raw, ...route }, await this.routing.scopeFor(raw.workspaceId)));
    }
    if (modelOptionOverrides) await this.assertModelOptionOverrides(task, modelOptionOverrides);
    const row = await this.db.write((db) =>
      db
        .update(tasks)
        .set({
          ...columns,
          ...(modelOptionOverrides ? { modelOptionOverrides: modelOptionOverrides.length > 0 ? modelOptionOverrides : null } : {}),
          updatedAt: Date.now(),
        })
        .where(eq(tasks.id, id))
        .returning()
        .get(),
    );
    return await this.changed(row!);
  }

  /** Promote a draft to ready. Blockers are derived at read and pick time. */
  async promote(id: number): Promise<TaskRow> {
    return withTaskLock(id, async () => {
      const task = await this.get(id);
      if (task.state !== 'draft') {
        throw new DomainError('invalid_state', `task ${id} is ${task.state}; only drafts can be promoted to ready`);
      }
      return this.setState(id, 'ready');
    });
  }

  async setExecution(id: number, execution: TaskExecution | null): Promise<TaskRow> {
    const row = await this.db.write((db) =>
      db.update(tasks).set({ execution, updatedAt: Date.now() }).where(eq(tasks.id, id)).returning().get(),
    );
    return await this.changed(row!);
  }

  async setTicketClosePending(id: number, pending: boolean): Promise<TaskRow> {
    const row = await this.db.write((db) =>
      db.update(tasks).set({ ticketClosePending: pending, updatedAt: Date.now() }).where(eq(tasks.id, id)).returning().get(),
    );
    return await this.changed(row!);
  }

  /**
   * Resume an escalated ticket's Attempt loop: back to ready with optional
   * guidance recorded as feedback for the next Attempt. Native Tasks bake it
   * into the prompt; a mirrored Task's prompt is re-derived from its ticket,
   * so its feedback rides the column.
   */
  async requeue(id: number, feedback?: string, continuation?: 'full' | 'condensed'): Promise<TaskRow> {
    return withTaskLock(id, async () => {
      const task = await this.get(id);
      if (task.state !== 'escalated') {
        throw new DomainError('invalid_state', `task ${id} is ${task.state}; only escalated tasks can be re-queued`);
      }
      const trimmed = feedback?.trim();
      const patch: Partial<TaskRow> = {
        state: 'ready',
        escalationReason: null,
        escalationCause: null,
        updatedAt: Date.now(),
        feedback: null,
        continuationChoice: continuation ?? null,
      };
      if (trimmed) {
        if (task.origin === 'mirrored') patch.feedback = trimmed;
        else patch.prompt = `${task.prompt}\n\n## Feedback from the previous attempt\n\n${trimmed}`;
      }
      const row = await this.db.write((db) =>
        db.update(tasks).set(patch).where(eq(tasks.id, id)).returning().get(),
      );
      return await this.changed(row!);
    });
  }

  /** Return a cancelled task to the queue in place — the inverse of {@link cancel}. */
  async uncancel(id: number): Promise<TaskRow> {
    return withTaskLock(id, async () => {
      const task = await this.get(id);
      if (task.state !== 'cancelled') {
        throw new DomainError('invalid_state', `task ${id} is ${task.state}; only cancelled tasks can be uncancelled`);
      }
      return this.setState(id, 'ready');
    });
  }

  /**
   * Hand the ticket to a human. `reason` is the trigger's recorded fact and
   * stays on the row until an operator Accepts, Retries with guidance, or Closes it.
   */
  async escalate(id: number, reason: string, cause?: EscalationCause): Promise<TaskRow> {
    return withTaskLock(id, async () => {
      assertTaskTransition(id, (await this.getRaw(id)).state, 'escalated');
      const row = await this.db.write((db) =>
        db
          .update(tasks)
          .set({ state: 'escalated', escalationReason: reason, escalationCause: cause ?? null, updatedAt: Date.now() })
          .where(eq(tasks.id, id))
          .returning()
          .get(),
      );
      const task = await this.changed(row!);
      this.onNotify('task.escalated', task);
      await this.blockerGraph.emitDependents(id);
      return task;
    });
  }

  async cancel(id: number): Promise<TaskRow> {
    return withTaskLock(id, async () => {
      const task = await this.get(id);
      if (!CANCELLABLE_STATES.includes(task.state)) {
        throw new DomainError('invalid_state', `task ${id} is ${task.state}, which is terminal`);
      }
      return this.setState(id, 'cancelled');
    });
  }

  async pause(id: number): Promise<TaskRow> {
    return withTaskLock(id, async () => {
      const task = await this.get(id);
      if (task.state !== 'working') throw new DomainError('invalid_state', `task ${id} is ${task.state}, not working`);
      return this.setState(id, 'paused');
    });
  }

  async resume(id: number): Promise<TaskRow> {
    return withTaskLock(id, async () => {
      const task = await this.get(id);
      if (task.state !== 'paused') throw new DomainError('invalid_state', `task ${id} is ${task.state}, not paused`);
      return this.setState(id, 'working');
    });
  }

  /** Record how the next Attempt should re-attach to its prior Session: `full`
   * reuses the retained conversation, `condensed` starts a fresh one. */
  async setContinuationChoice(id: number, choice: 'full' | 'condensed'): Promise<TaskRow> {
    return withTaskLock(id, async () => {
      const row = await this.db.write((db) =>
        db.update(tasks).set({ continuationChoice: choice }).where(eq(tasks.id, id)).returning().get(),
      );
      return this.changed(row!);
    });
  }

  /** Operator override: force a working task straight to done. Unblocks
   * dependents like any completion. Pairs with runner.completeForTask, which
   * stops the still-running agent. */
  async complete(id: number): Promise<TaskRow> {
    return withTaskLock(id, async () => {
      const task = await this.get(id);
      if (task.state !== 'working') {
        throw new DomainError('invalid_state', `task ${id} is ${task.state}, not working`);
      }
      return this.setState(id, 'done');
    });
  }

  async setState(id: number, state: TaskState): Promise<TaskRow> {
    return withTaskLock(id, async () => {
      assertTaskTransition(id, (await this.getRaw(id)).state, state);
      const row = await this.db.write((db) =>
        db
          .update(tasks)
          .set({ state, updatedAt: Date.now(), ...(state === 'escalated' ? {} : { escalationReason: null, escalationCause: null }) })
          .where(eq(tasks.id, id))
          .returning()
          .get(),
      );
      const task = await this.resolve(row!);
      this.onChanged(task);
      const notification = STATE_NOTIFICATIONS[state];
      if (notification) this.onNotify(notification, task);
      if (state === 'done' || state === 'cancelled') {
        this.onDisposition(state, task);
        await this.blockerGraph.emitDependents(id);
        if (state === 'done' && task.workspaceId !== null && task.trackerRef !== null) {
          await this.emitEpicHeldMembers(task.workspaceId, task.trackerRef);
        }
      }
      return task;
    });
  }

  /**
   * Point a not-yet-spawned Task at a base branch. Idempotent: returns the
   * current row without writing when the value is unchanged. State-agnostic —
   * the caller must only retarget pre-spawn Tasks. A worktree Task's recorded
   * repos pin the old base, so they are dropped.
   */
  async setBaseBranch(id: number, baseBranch: string | null): Promise<TaskRow> {
    const raw = await this.getRaw(id);
    const current = await this.resolve(raw);
    if (raw.baseBranch === baseBranch) return current;
    const row = await this.db.write((db) =>
      db
        .update(tasks)
        .set({ baseBranch, ...(current.isolationMode === 'worktree' ? { repos: null } : {}), updatedAt: Date.now() })
        .where(eq(tasks.id, id))
        .returning()
        .get(),
    );
    return await this.changed(row!);
  }

  async dependsOn(taskId: number): Promise<number[]> {
    return this.blockerGraph.dependsOn(taskId);
  }

  async dependents(taskId: number): Promise<number[]> {
    return this.blockerGraph.dependents(taskId);
  }

  private assertOperatorEditable(task: TaskRow): void {
    if (task.origin === 'mirrored') {
      throw new DomainError('conflict', `task ${task.id} is mirrored; its blocking is tracker-owned and read-only`);
    }
  }

  doneMirroredIdsByRef(workspaceId: number, refs: TrackerRef[]): Promise<Map<TrackerRef, number>> {
    return this.mirror.doneMirroredIdsByRef(workspaceId, refs);
  }

  /**
   * Set a mirrored Task's dependency edges to exactly `dependsOnIds` — the
   * tracker's `blockedBy` projected onto real edges — then re-derive
   * blocked⇄ready. A live Attempt is never interrupted and nothing cascades.
   */
  async reconcileMirroredDeps(taskId: number, dependsOnIds: number[]): Promise<void> {
    await this.mirror.reconcileMirroredDeps(taskId, dependsOnIds);
  }

  async addDependency(taskId: number, dependsOnId: number): Promise<TaskWithDeps> {
    return this.blockerGraph.addDependency(taskId, dependsOnId);
  }

  async removeDependency(taskId: number, dependsOnId: number): Promise<TaskWithDeps> {
    return this.blockerGraph.removeDependency(taskId, dependsOnId);
  }

  /** Cancel a task and everything that transitively depends on it. */
  async cancelWithDependents(id: number): Promise<number[]> {
    return this.blockerGraph.cancelWithDependents(id);
  }

  /**
   * Hard-delete a Task: removes the row outright, with every Attempt and its
   * children first, in one transaction. Distinct from Cancel, which keeps the
   * record. Refused for a `working` Task ({@link decideTaskDeletion}); callers
   * tear down any parked harness process first. A mirrored Task additionally
   * writes a `tracker_dismissals` tombstone so a re-poll can't resurrect it.
   */
  async delete(id: number): Promise<void> {
    return withTaskLock(id, async () => {
      const task = await this.get(id);
      const initial = decideTaskDeletion(task);
      if (!initial.ok) throw new DomainError('invalid_state', initial.reason!);
      try {
        await this.beforeDelete(task);
      } catch (err) {
        logger.warn('beforeDelete hook failed', { taskId: id, error: err instanceof Error ? err.message : String(err) });
      }
      const decision = decideTaskDeletion(await this.get(id));
      if (!decision.ok) throw new DomainError('invalid_state', decision.reason!);
      await this.removeTaskCascade(id, decision.tombstone);
    });
  }

  /**
   * Poll-time demotion: a mirrored Task whose ticket is now a container is
   * removed — row, Attempts, edges — WITHOUT a `tracker_dismissals` tombstone,
   * so it stays re-derivable as a container. Deferred while the row is still
   * `working`; a later poll removes it once it settles.
   */
  async demoteMirroredToContainer(workspaceId: number, trackerRef: TrackerRef): Promise<void> {
    await this.mirror.demoteMirroredToContainer(workspaceId, trackerRef);
  }

  private async removeTaskCascade(id: number, tombstone: DeletionDecision['tombstone']): Promise<void> {
    const formerDependents = await this.blockerGraph.dependents(id);
    await this.db.transaction(async (tx) => {
      const sessionRowIds = [
        ...new Set(
          (
            await tx
              .select({ sid: attempts.sessionRowId })
              .from(attempts)
              .where(eq(attempts.taskId, id))
              .all()
          )
            .map((r) => r.sid)
            .filter((sid): sid is number => sid != null),
        ),
      ];
      await deleteAttemptsAndChildrenAsync(tx, [id]);
      if (sessionRowIds.length > 0) {
        const stillReferenced = new Set(
          (
            await tx
              .select({ sid: attempts.sessionRowId })
              .from(attempts)
              .where(inArray(attempts.sessionRowId, sessionRowIds))
              .all()
          )
            .map((r) => r.sid)
            .filter((sid): sid is number => sid != null),
        );
        const orphaned = sessionRowIds.filter((sid) => !stillReferenced.has(sid));
        if (orphaned.length > 0) await tx.delete(sessions).where(inArray(sessions.id, orphaned)).run();
      }
      await tx.delete(taskChannels).where(eq(taskChannels.taskId, id)).run();
      await tx
        .delete(taskDependencies)
        .where(or(eq(taskDependencies.taskId, id), eq(taskDependencies.dependsOnId, id)))
        .run();
      await tx.delete(tasks).where(eq(tasks.id, id)).run();
      if (tombstone) {
        await tx
          .insert(trackerDismissals)
          .values({
            workspaceId: tombstone.workspaceId,
            trackerRef: tombstone.trackerRef,
            dismissedAt: Date.now(),
          })
          .onConflictDoNothing()
          .run();
        if (tombstone.workspaceId !== null) {
          await tx
            .delete(epics)
            .where(and(eq(epics.workspaceId, tombstone.workspaceId), eq(epics.trackerRef, tombstone.trackerRef)))
            .run();
        }
      }
    });
    this.epicHold.invalidate();
    await this.blockerGraph.rederiveAndEmitBlockers(formerDependents);
    this.onRemoved(id);
  }

  async withDeps(task: TaskRow): Promise<TaskWithDeps> {
    const dependsOn = await this.dependsOn(task.id);
    const depStates = await Promise.all(dependsOn.map(async (depId) => (await this.get(depId)).state));
    const epicBlockers = this.epicBlockersOf(task, await this.epicHold.index(task.workspaceId ?? undefined));
    const openBlockerCount = depStates.filter((state) => state !== 'done').length + epicBlockers.length;
    const containerRefs = await this.containerRefs(task.workspaceId ?? undefined);
    const triage = await this.triageLabels(task.workspaceId ?? undefined);
    const raw = await this.getRaw(task.id);
    return {
      ...task,
      dependsOn,
      dependents: await this.dependents(task.id),
      blockedOnFailed: task.state === 'ready' && depStates.some((s) => s === 'escalated' || s === 'cancelled'),
      openBlockerCount,
      epicBlockers,
      agentWorkable: this.agentWorkable(task, openBlockerCount, containerRefs, triage),
      humanOnly: this.humanOnly(task, containerRefs, triage),
      isEpic: this.isEpic(task, containerRefs),
      overrides: this.overridesOf(raw),
      ...this.routing.routingFieldsOf(raw, await this.routing.scopeFor(raw.workspaceId)),
    };
  }

  async listWithDeps(query: TaskListQuery = {}): Promise<TaskWithDeps[]> {
    const filters = [
      query.workspaceId ? eq(tasks.workspaceId, query.workspaceId) : undefined,
      query.state === 'open'
        ? notInArray(tasks.state, TERMINAL_STATES)
        : filterList(query.state).length > 0
          ? inArray(tasks.state, filterList(query.state))
          : undefined,
      query.parent !== undefined ? eq(tasks.trackerParent, trackerRef(query.parent)) : undefined,
    ].filter((f) => f !== undefined);
    const [rawRows, workspaceRows] = await Promise.all([
      this.db.read((db) =>
        db
          .select()
          .from(tasks)
          .where(filters.length > 0 ? and(...filters) : undefined)
          .all(),
      ),
      this.getWorkspaces(),
    ]);
    const scopeOf = this.routing.scopes(workspaceRows);
    let listed = await this.resolveRows(rawRows, scopeOf);
    const harnessList = filterList(query.harness);
    if (harnessList.length) listed = listed.filter((task) => harnessList.includes(task.harness));
    const priorityList = filterList(query.priority);
    if (priorityList.length) listed = listed.filter((task) => priorityList.includes(task.priority));
    const needle = query.q?.trim().toLowerCase();
    if (needle) {
      listed = listed.filter(
        (task) =>
          task.prompt.toLowerCase().includes(needle) || (task.trackerTitle?.toLowerCase().includes(needle) ?? false),
      );
    }
    if (query.sortBy) {
      const dir = query.order === 'desc' ? -1 : 1;
      listed = listed.sort((a, b) => compareListRows(query.sortBy!, a, b) * dir);
    }
    if (listed.length === 0) return [];
    const ids = listed.map((task) => task.id);
    const [dependencyRows, dependentRows] = await Promise.all([
      this.db.read((db) =>
        db
          .select({ taskId: taskDependencies.taskId, dependsOnId: taskDependencies.dependsOnId, state: tasks.state })
          .from(taskDependencies)
          .innerJoin(tasks, eq(taskDependencies.dependsOnId, tasks.id))
          .where(inArray(taskDependencies.taskId, ids))
          .all(),
      ),
      this.db.read((db) =>
        db
          .select({ taskId: taskDependencies.taskId, dependsOnId: taskDependencies.dependsOnId })
          .from(taskDependencies)
          .where(inArray(taskDependencies.dependsOnId, ids))
          .all(),
      ),
    ]);
    const rawById = new Map(rawRows.map((task) => [task.id, task]));
    const dependsOn = new Map(ids.map((id) => [id, [] as number[]]));
    const dependents = new Map(ids.map((id) => [id, [] as number[]]));
    const failedDependencies = new Set<number>();
    const openBlockerCounts = new Map(ids.map((id) => [id, 0]));
    await forEachYielding(dependencyRows, (edge) => {
      dependsOn.get(edge.taskId)?.push(edge.dependsOnId);
      if (edge.state !== 'done') openBlockerCounts.set(edge.taskId, (openBlockerCounts.get(edge.taskId) ?? 0) + 1);
      if (edge.state === 'escalated' || edge.state === 'cancelled') failedDependencies.add(edge.taskId);
    });
    await forEachYielding(dependentRows, (edge) => {
      dependents.get(edge.dependsOnId)?.push(edge.taskId);
    });
    const containerRefs = await this.containerRefs(query.workspaceId);
    const triage = await this.triageLabels(query.workspaceId);
    const holdIndex = await this.epicHold.index(query.workspaceId);
    const result: TaskWithDeps[] = [];
    await forEachYielding(listed, (task) => {
      const raw = rawById.get(task.id);
      if (!raw) return;
      const epicBlockers = this.epicBlockersOf(task, holdIndex);
      const openBlockerCount = (openBlockerCounts.get(task.id) ?? 0) + epicBlockers.length;
      result.push({
        ...task,
        dependsOn: dependsOn.get(task.id) ?? [],
        dependents: dependents.get(task.id) ?? [],
        blockedOnFailed: task.state === 'ready' && failedDependencies.has(task.id),
        openBlockerCount,
        epicBlockers,
        agentWorkable: this.agentWorkable(task, openBlockerCount, containerRefs, triage),
        humanOnly: this.humanOnly(task, containerRefs, triage),
        isEpic: this.isEpic(task, containerRefs),
        overrides: this.overridesOf(raw),
        ...this.routing.routingFieldsOf(raw, scopeOf(task.workspaceId)),
      });
    });
    return result;
  }

}
