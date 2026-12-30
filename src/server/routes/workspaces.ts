import { GH_TOO_OLD_MESSAGE, isGhTooOld } from '../../tracker/github.js';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { TrackingContext } from '../app.js';
import type { WorkspaceRow } from '../../db/schema.js';
import type { ResolvedTracker } from '../../tracker/adapter.js';
import { createWorkspaceInputSchema, updateWorkspaceInputSchema, codeRepositorySchema, workspaceOverridesSchema } from '../../domain/workspaces.js';
import { configuredTrackerSchema } from '../../tracker/configured.js';
import { triageLabelsOverrideSchema } from '../../tracker/triage-labels.js';
import type { ModelOptionOverlayEntry } from '../../config.js';
import { modelChoiceRefusal } from '../../domain/model-catalog.js';
import { type AppConfig, CLASSIFIER_BACKENDS, classifierEndpointSchema, EXPORT_STATES, modelOptionIssues, modelOptionOverrideSchema, redactPatternsSchema } from '../../config.js';
import {
  routingLabelOverrideSchema,
  workflowLabelOverrideSchema,
  budgetGuardrailSchema,
  unpricedModelsForCostCap,
  costCapMessage,
} from '../../config.js';
import { forEachYielding } from '../../reliability/yield.js';
import { requestActor } from '../operator-inputs.js';
import { requestIsOperator } from '../auth.js';
import type { AppContext } from '../app.js';
import { resolveScoped, routingLabelIssueMessage, routingLabelOverlayIssues } from '../../domain/setting-override.js';
import { parseRoutingLabelOverlay } from '../../domain/routing-labels.js';
import { parseWorkflowLabelOverlay, workflowReferenceProblems } from '../../domain/workflow-labels.js';
import { parseWorkspaceWorkflowVars, validateVarOverrides, workspaceWorkflowVarsSchema } from '../../domain/workflow-vars.js';
import { parseWorkflow } from '../../domain/workflow.js';
import { parseClassifierEndpoint, parseModelOptionOverlay } from '../../domain/model-options.js';
import { DomainError } from '../../domain/errors.js';
import { idParamsSchema, errorResponse } from '../schemas.js';
import { listResponse, paginate, paginationQuerySchema } from '../pagination.js';
import { assertWorkspaceExecutionTargets, directWorkspaceRefusal, workspaceMixedRefusal } from '../../execution/workspace-execution-targets.js';
import { maskWorkspaceSecrets } from '../../archive/export-secrets.js';

/** The Resolved Tracker flattened for the API; `null` when tracking is off. `ok` discriminates `label` vs (`code`, `reason`). */
const resolvedTrackerSchema = z
  .object({
    ok: z.boolean().meta({ example: true }),
    label: z.string().nullable().meta({ example: 'GitHub' }),
    kind: z.string().nullable().meta({ example: 'github' }),
    source: z.enum(['configured', 'detected', 'code-repository']).nullable().meta({ example: 'detected' }),
    code: z.string().nullable().meta({ example: null }),
    reason: z.string().nullable().meta({ example: null }),
  })
  .nullable()
  .meta({ description: 'The tracker this Workspace resolved (issue #83), or null when tracking is off.' });

/** A Workspace as the API serves it: the `WorkspaceRow` plus its `resolvedTracker`. */
const workspaceSchema = z
  .object({
    id: z.number().meta({ example: 1 }),
    name: z.string().meta({ example: 'Harmonic' }),
    workingDir: z.string().meta({ example: '/home/dev/harmonic' }),
    color: z.string().regex(/^#[0-9A-F]{6}$/i).meta({ example: '#FA6152' }),
    trackerEnabled: z.boolean().meta({ example: false }),
    trackerPollIntervalSeconds: z.number().meta({ example: 60 }),
    excludedDirectories: z.array(z.string()).meta({ example: ['.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.turbo', 'out', 'target'] }),
    resolvedTracker: resolvedTrackerSchema,
    // Setting overrides: null ⇒ inherit the global default.
    harness: z.string().nullable().meta({ example: null }),
    model: z.string().nullable().meta({ example: null }),
    chatHarness: z.string().nullable().meta({ example: null }),
    chatModel: z.string().nullable().meta({ example: null }),
    isolationMode: z.string().nullable().meta({ example: null }),
    priority: z.string().nullable().meta({ example: null }),
    /** Conflict-resolve-turn bound; null inherits `config.defaults.conflictResolveTurns`. */
    conflictResolveTurns: z.number().nullable().meta({ example: null }),
    maxConcurrentAttempts: z.number().nullable().meta({ example: null }),
    autoRunnerEnabled: z.boolean().nullable().meta({ example: null }),
    agentMessagesEnabled: z.boolean().nullable().meta({ example: null }),
    agentMessagesSendCap: z.number().nullable().meta({ example: null }),
    /** Whether Agent Messages are on for this Workspace after Baseline → Global → Workspace resolution. */
    effectiveAgentMessagesEnabled: z.boolean().meta({ example: false }),
    /** Per-workspace attempt cap; null inherits `config.maxAttempts`. */
    maxAttempts: z.number().nullable().meta({ example: null }),
    contextReuseTokenLimit: z.number().nullable().meta({ example: null }),
    /** Routing Label overlay; null inherits every global Routing Label in order. */
    routingLabels: routingLabelOverrideSchema.nullable().meta({ example: null }),
    /** `local` is always available; null inherits every enabled target. */
    executionTargets: z.array(z.string()).nullable().meta({ example: null }),
    workflow: z.string().nullable().meta({ example: null }),
    epicWorkflow: z.string().nullable().meta({ example: null }),
    workflowLabels: workflowLabelOverrideSchema.nullable().meta({ example: null }),
    workflowVars: workspaceWorkflowVarsSchema.nullable().meta({ description: 'Per-workflow overrides of declared `vars:`, keyed by workflow name then var name; null when none.', example: null }),
    /** Model Option overlay; null inherits every global Model Option in order, enabled. */
    modelOptions: modelOptionOverrideSchema.nullable().meta({ example: null }),
    classifierEnabled: z.boolean().nullable().meta({ example: null }),
    workflowClassifierEnabled: z.boolean().nullable().meta({ example: null }),
    classifierBackend: z.enum(CLASSIFIER_BACKENDS).nullable().meta({ example: null }),
    classifierTimeoutSeconds: z.number().nullable().meta({ example: null }),
    classifierTypesafeModel: z.string().nullable().meta({ example: null }),
    classifierTypesafeSecret: z.string().nullable().meta({ example: null }),
    classifierHarness: z.string().nullable().meta({ example: null }),
    classifierModel: z.string().nullable().meta({ example: null }),
    classifierEndpoint: classifierEndpointSchema.nullable().meta({ example: null }),
    guardrailBudget: budgetGuardrailSchema.nullable().meta({ example: null }),
    guardrailProgress: z.boolean().nullable().meta({ example: null }),
    /** Tool-timeout bound override; null inherits `config.guardrails.toolTimeoutMinutes`. */
    toolTimeoutMinutes: z.number().nullable().meta({ example: null }),
    /** Pause message override; null inherits `config.pauseMessage`. */
    pauseMessage: z.string().nullable().meta({ example: null }),
    /** Epic integration merge-conflict prompt override; null inherits `config.merge.epicConflictPrompt`. */
    mergeEpicConflictPrompt: z.string().nullable().meta({ example: null }),
    mergeEpicRefreshPrompt: z.string().nullable().meta({ example: null }),
    exportEnabled: z.boolean().nullable().meta({ example: null }),
    exportDirectoryPath: z.string().nullable().meta({ example: null }),
    exportS3Endpoint: z.string().nullable().meta({ example: null }),
    exportS3Region: z.string().nullable().meta({ example: null }),
    exportS3Bucket: z.string().nullable().meta({ example: null }),
    exportS3Prefix: z.string().nullable().meta({ example: null }),
    exportS3ForcePathStyle: z.boolean().nullable().meta({ example: null }),
    /** Masked when set: a set key is always returned as the mask, never the value. */
    exportS3AccessKeyId: z.string().nullable().meta({ example: null }),
    exportS3SecretAccessKey: z.string().nullable().meta({ example: null }),
    exportRedactPatterns: redactPatternsSchema.nullable().meta({ example: null }),
    exportIncludeStates: z.array(z.enum(EXPORT_STATES)).nullable().meta({ example: null }),
    configuredTracker: configuredTrackerSchema.nullable().meta({ example: null }),
    codeRepository: codeRepositorySchema.nullable().meta({ example: null }),
    disabledChildRepos: z.array(z.string()).nullable().meta({ example: null }),
    childCodeRepositories: z.record(z.string(), codeRepositorySchema).nullable().meta({ example: null }),
    triageLabels: triageLabelsOverrideSchema.nullable().meta({ example: null }),
    archiveRetentionDays: z.number().nullable().meta({ example: null }),
    archiveRetentionMaxTotalMB: z.number().nullable().meta({ example: null }),
    createdAt: z.number().meta({ example: 1784030400000 }),
    updatedAt: z.number().meta({ example: 1784032260000 }),
  })
  .meta({ id: 'Workspace' });

const classifierTestBodySchema = z.object({
  title: z.string().trim().min(1).default('Fix the flaky retry in the payment webhook handler'),
  description: z.string().default('The webhook handler retries without backoff and sometimes double-charges. Add backoff and a test.'),
  labels: z.array(z.string()).default([]),
  /** Unsaved classifier settings from the form; omitted fields use the saved Workspace. */
  settings: z
    .object({
      modelOptions: workspaceOverridesSchema.shape.modelOptions,
      classifierBackend: workspaceOverridesSchema.shape.classifierBackend,
      classifierTimeoutSeconds: workspaceOverridesSchema.shape.classifierTimeoutSeconds,
      classifierTypesafeModel: workspaceOverridesSchema.shape.classifierTypesafeModel,
      classifierTypesafeSecret: workspaceOverridesSchema.shape.classifierTypesafeSecret,
      classifierHarness: workspaceOverridesSchema.shape.classifierHarness,
      classifierModel: workspaceOverridesSchema.shape.classifierModel,
      classifierEndpoint: workspaceOverridesSchema.shape.classifierEndpoint,
    })
    .optional(),
});

const classifierTestResponseSchema = z.object({
  outcome: z.enum(['chosen', 'abstained']).meta({ example: 'chosen' }),
  optionId: z.string().nullable().meta({ example: 'opus-deep' }),
  reason: z.string().meta({ example: 'Spans several files and a concurrency concern.' }),
  prompt: z.string().nullable().describe('The Resolved Prompt the classifier received.'),
});

const workspaceSummarySchema = workspaceSchema.pick({ id: true, name: true, color: true }).meta({ id: 'WorkspaceSummary' });

const workspacesListResponseSchema = listResponse('workspaces', workspaceSchema);
const workspaceSummariesListResponseSchema = listResponse('workspaces', workspaceSummarySchema);

type WorkspaceUpdate = z.output<typeof updateWorkspaceInputSchema>;

export async function workspaceRoutes(fastify: FastifyInstance, ctx: Pick<TrackingContext, 'workspaces' | 'settingsStore' | 'trackerManager' | 'workspaceWatcher'> & Pick<AppContext, 'auth' | 'tasks' | 'archive' | 'workflows' | 'routeClassifier' | 'executionTargets'>): Promise<void> {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  const serializeResolvedTracker = (r: ResolvedTracker | null) =>
    r === null
      ? null
      : r.ok
        ? { ok: true, label: r.label, kind: r.name, source: r.source, code: null, reason: null }
        : { ok: false, label: null, kind: null, source: null, code: r.code, reason: r.reason };

  const assertModelOptionOverlay = (overlay: ModelOptionOverlayEntry[]) => {
    const taken = new Set(ctx.settingsStore.getGlobal().modelOptions.map((o) => o.id));
    overlay.forEach((entry, index) => {
      if (entry.kind !== 'local') return;
      if (taken.has(entry.modelOption.id)) throw new DomainError('validation', `modelOptions.${index}.modelOption.id: model option id '${entry.modelOption.id}' is already used`);
      taken.add(entry.modelOption.id);
    });
    const locals = overlay.flatMap((entry, index) => (entry.kind === 'local' ? [{ index, option: entry.modelOption }] : []));
    const [first] = modelOptionIssues(locals.map((l) => l.option), ctx.settingsStore.getGlobal().harnesses);
    if (first) throw new DomainError('validation', `modelOptions.${locals[first.index]!.index}.modelOption.${first.field}: ${first.message}`);
  };

  const assertRoutingLabelOverlay = (overlay: WorkspaceUpdate['routingLabels']) => {
    if (!overlay) return;
    const first = routingLabelOverlayIssues(overlay, ctx.settingsStore.getGlobal().routingLabels)[0];
    if (first) {
      const entry = overlay[first.index];
      const label = entry?.kind === 'local' ? entry.routingLabel.label : '';
      throw new DomainError('validation', `routingLabels.${first.index}.routingLabel.label: ${routingLabelIssueMessage(first, label)}`);
    }
    const harnesses = ctx.settingsStore.getGlobal().harnesses;
    overlay.forEach((entry, index) => {
      if (entry.kind === 'local' && !harnesses[entry.routingLabel.harness]) {
        throw new DomainError('validation', `routingLabels.${index}.routingLabel.harness: harness '${entry.routingLabel.harness}' is not configured`);
      }
      const refusal = entry.kind === 'local' && modelChoiceRefusal(harnesses, entry.routingLabel.harness, entry.routingLabel.model);
      if (refusal) throw new DomainError('validation', `routingLabels.${index}.routingLabel.model: ${refusal}`);
    });
  };

  const MODEL_CHOICES = [
    { harness: 'harness', model: 'model', inherited: (global: AppConfig) => global.defaults.harness },
    { harness: 'chatHarness', model: 'chatModel', inherited: (global: AppConfig) => global.chat.harness },
    { harness: 'classifierHarness', model: 'classifierModel', inherited: (global: AppConfig) => global.classifier.harness ?? global.defaults.harness },
  ] as const;

  const assertModelChoices = (current: WorkspaceRow, body: WorkspaceUpdate) => {
    const global = ctx.settingsStore.getGlobal();
    for (const { harness, model, inherited } of MODEL_CHOICES) {
      if (body[harness] === undefined && body[model] === undefined) continue;
      const chosen = body[model] === undefined ? current[model] : body[model];
      const harnessId = (body[harness] === undefined ? current[harness] : body[harness]) ?? inherited(global);
      const refusal = chosen && modelChoiceRefusal(global.harnesses, harnessId, chosen);
      if (refusal) throw new DomainError('validation', `${model}: ${refusal}`);
    }
  };

  const assertWorkflowReferences = (body: WorkspaceUpdate) => {
    if (!(body.workflowLabels || body.workflow || body.epicWorkflow)) return;
    const global = ctx.settingsStore.getGlobal();
    const first = workflowReferenceProblems(ctx.workflows, { workflow: body.workflow ?? null, epicWorkflow: body.epicWorkflow ?? null, overlay: body.workflowLabels ?? null, globals: global.workflowLabels })[0];
    if (first) throw new DomainError('validation', first);
  };

  const assertWorkflowVarOverrides = async (workflowVars: WorkspaceUpdate['workflowVars']) => {
    if (!workflowVars) return;
    for (const [name, overrides] of Object.entries(workflowVars)) {
      const entry = ctx.workflows.list().find((w) => w.name === name);
      if (!entry) throw new DomainError('validation', `workflowVars.${name}: No workflow is named ${name}`);
      const defaults = parseWorkflow((await ctx.workflows.getVersion(name, entry.version)).text).vars;
      const first = validateVarOverrides(defaults, overrides)[0];
      if (first) throw new DomainError('validation', `workflowVars.${name}.${first}`);
    }
  };

  const assertGuardrailBudget = (budget: WorkspaceUpdate['guardrailBudget']) => {
    if (!budget) return;
    const unpriced = unpricedModelsForCostCap(budget, ctx.settingsStore.getGlobal());
    if (unpriced.length > 0) throw new DomainError('validation', `guardrailBudget.costUsd: ${costCapMessage(unpriced)}`);
  };

  const mergedWorkspace = (current: WorkspaceRow, body: WorkspaceUpdate) => {
    const pick = <K extends keyof WorkspaceRow & keyof WorkspaceUpdate>(key: K): WorkspaceRow[K] | NonNullable<WorkspaceUpdate[K]> | null =>
      body[key] === undefined ? current[key] : (body[key] as NonNullable<WorkspaceUpdate[K]> | null);
    return { isolationMode: pick('isolationMode'), workflow: pick('workflow'), codeRepository: pick('codeRepository') };
  };

  const assertWorkflowAssignmentRefusals = async (current: WorkspaceRow, body: WorkspaceUpdate) => {
    const merged = mergedWorkspace(current, body);
    const workflowLabels = body.workflowLabels === undefined ? current.workflowLabels : body.workflowLabels === null ? null : JSON.stringify(body.workflowLabels);
    const name = body.name ?? current.name;
    const global = ctx.settingsStore.getGlobal();
    const directRefusal = directWorkspaceRefusal(ctx.workflows, { name, isolationMode: merged.isolationMode, workflow: merged.workflow, workflowLabels }, global);
    if (directRefusal) throw new DomainError('validation', directRefusal);
    const mixedRefusal = await workspaceMixedRefusal(
      ctx.workflows,
      { name, workingDir: body.workingDir ?? current.workingDir, codeRepository: merged.codeRepository, workflow: merged.workflow, workflowLabels },
      global,
    );
    if (mixedRefusal) throw new DomainError('validation', mixedRefusal);
  };

  /** A Workspace row plus its live Resolved Tracker; JSON-text override columns parsed back to the shape a client PATCHes. */
  const serialize = (ws: WorkspaceRow) => ({
    ...maskWorkspaceSecrets(ws),
    routingLabels: parseRoutingLabelOverlay(ws.routingLabels),
    workflowLabels: parseWorkflowLabelOverlay(ws.workflowLabels),
    workflowVars: parseWorkspaceWorkflowVars(ws.workflowVars),
    modelOptions: parseModelOptionOverlay(ws.modelOptions),
    classifierEndpoint: parseClassifierEndpoint(ws.classifierEndpoint),
    exportRedactPatterns: ws.exportRedactPatterns ? JSON.parse(ws.exportRedactPatterns) : null,
    exportIncludeStates: ws.exportIncludeStates ? JSON.parse(ws.exportIncludeStates) : null,
    configuredTracker: ws.configuredTracker ? JSON.parse(ws.configuredTracker) : null,
    triageLabels: ws.triageLabels ? JSON.parse(ws.triageLabels) : null,
    guardrailBudget: ws.guardrailBudget ? JSON.parse(ws.guardrailBudget) : null,
    effectiveAgentMessagesEnabled: resolveScoped('agentMessagesEnabled', ws.agentMessagesEnabled, ctx.settingsStore.getGlobal().agentMessages.enabled),
    resolvedTracker: serializeResolvedTracker(ctx.trackerManager.resolvedTracker(ws.id)),
  });

  app.get(
    '/workspaces',
    {
      schema: {
        tags: ['Workspaces'],
        description: 'List Workspaces. A read-scoped key is served only the id, name and color of each Workspace (never its config).',
        security: [{ bearerAuth: [] }, { sessionCookie: [] }],
        querystring: paginationQuerySchema,
        response: {
          200: z
            .union([workspacesListResponseSchema, workspaceSummariesListResponseSchema])
            .describe('Every Workspace, oldest first: the full Workspace for an operator or full-scope key, id/name/color only for a read-scoped key.'),
        },
      },
    },
    async (req) => {
      const { limit, offset } = req.query;
      const rows = await ctx.workspaces.list();
      if (!(await requestIsOperator(req, ctx.auth))) {
        const { items, total } = paginate(rows.map(({ id, name, color }) => ({ id, name, color })), { limit, offset });
        return { workspaces: items, total };
      }
      const { items, total } = paginate(rows.map(serialize), { limit, offset });
      return { workspaces: items, total };
    },
  );

  app.post(
    '/workspaces',
    {
      schema: {
        tags: ['Workspaces'],
        description:
          'Create a Workspace: a named Working Directory, unique by absolute path.',
        security: [{ bearerAuth: [] }, { sessionCookie: [] }],
        body: createWorkspaceInputSchema,
        response: {
          201: workspaceSchema.describe('The created Workspace.'),
          400: errorResponse('The payload failed validation, or the working directory does not exist.'),
          409: errorResponse('Another Workspace already uses that absolute path.'),
        },
      },
    },
    async (req, reply) => {
      const workspace = await ctx.workspaces.create(req.body);
      await ctx.trackerManager.sync();
      return reply.status(201).send(serialize(workspace));
    },
  );

  app.get(
    '/workspaces/:id',
    {
      schema: {
        tags: ['Workspaces'],
        description: 'Get one Workspace.',
        security: [{ bearerAuth: [] }, { sessionCookie: [] }],
        params: idParamsSchema,
        response: {
          200: workspaceSchema.describe('The Workspace.'),
          404: errorResponse('No Workspace has that id.'),
        },
      },
    },
    async (req) => serialize(await ctx.workspaces.get(req.params.id)),
  );

  app.patch(
    '/workspaces/:id',
    {
      schema: {
        tags: ['Workspaces'],
        description:
          'Rename a Workspace or repoint its Working Directory.',
        security: [{ bearerAuth: [] }, { sessionCookie: [] }],
        params: idParamsSchema,
        body: updateWorkspaceInputSchema,
        response: {
          200: workspaceSchema.describe('The updated Workspace.'),
          400: errorResponse('The payload failed validation, or the working directory does not exist.'),
          404: errorResponse('No Workspace has that id.'),
          409: errorResponse('Another Workspace already uses that absolute path.'),
        },
      },
    },
    async (req) => {
      const body = req.body;
      assertRoutingLabelOverlay(body.routingLabels);
      assertModelChoices(await ctx.workspaces.get(req.params.id), body);
      assertWorkflowReferences(body);
      await assertWorkflowVarOverrides(body.workflowVars);
      if (body.modelOptions) assertModelOptionOverlay(body.modelOptions);
      assertGuardrailBudget(body.guardrailBudget);
      await assertWorkspaceExecutionTargets(await ctx.workspaces.get(req.params.id), body, {
        targets: ctx.executionTargets,
        globalIsolationMode: ctx.settingsStore.getGlobal().defaults.isolationMode,
      });
      await assertWorkflowAssignmentRefusals(await ctx.workspaces.get(req.params.id), body);
      const workspace = await ctx.workspaces.update(req.params.id, body);
      await ctx.trackerManager.sync();
      await ctx.workspaceWatcher.sync(await ctx.workspaces.list());
      return serialize(workspace);
    },
  );

  app.delete(
    '/workspaces/:id',
    {
      schema: {
        tags: ['Workspaces'],
        description:
          'Delete a Workspace and everything on its board, stopping its tracker poll loop. Refuses a Workspace with a running Task; deleting the last Workspace is allowed.',
        security: [{ bearerAuth: [] }, { sessionCookie: [] }],
        params: idParamsSchema,
        response: {
          204: z.null().describe('The Workspace and its board were deleted.'),
          404: errorResponse('No Workspace has that id.'),
          409: errorResponse('It has a running Task.'),
        },
      },
    },
    async (req, reply) => {
      const actor = await requestActor(req, ctx);
      const archived: Array<{ dir: string; taskId: number }> = [];
      await forEachYielding(await ctx.tasks.list({ workspaceId: req.params.id }), async (task) => {
        const dir = await ctx.archive.existingDir(task);
        if (dir) archived.push({ dir, taskId: task.id });
      });
      await ctx.workspaces.delete(req.params.id);
      await forEachYielding(archived, ({ dir, taskId }) => ctx.archive.markDeleted(dir, actor, taskId));
      await ctx.trackerManager.sync();
      await ctx.workspaceWatcher.sync(await ctx.workspaces.list());
      return reply.status(204).send(null);
    },
  );

  app.post(
    '/workspaces/:id/tracker/refresh',
    {
      schema: {
        tags: ['Workspaces'],
        description:
          'Force an immediate tracker poll for a Workspace — rescan its Working Directory and mirror any ticket changes onto the board now, instead of waiting for the next interval.',
        security: [{ bearerAuth: [] }, { sessionCookie: [] }],
        params: idParamsSchema,
        response: {
          200: z.object({ ok: z.literal(true) }).describe('The tracker was re-polled.'),
          404: errorResponse('No Workspace has that id.'),
          409: errorResponse('Tracking is not enabled for this Workspace, or the installed `gh` CLI is too old for the GitHub tracker.'),
          500: errorResponse('The tracker scan failed (e.g. an unreadable ticket directory).'),
        },
      },
    },
    async (req) => {
      const ws = await ctx.workspaces.get(req.params.id);
      if (!ws.trackerEnabled) throw new DomainError('conflict', `tracking is not enabled for workspace ${ws.id}`);
      try {
        await ctx.trackerManager.pollNow(ws.id);
      } catch (err) {
        if (isGhTooOld(err)) throw new DomainError('invalid_state', GH_TOO_OLD_MESSAGE);
        throw err;
      }
      return { ok: true as const };
    },
  );
  app.post(
    '/workspaces/:id/classifier-test',
    {
      schema: {
        tags: ['Workspaces'],
        description:
          'Run the Route Classifier once against a sample Ticket using the given settings (the saved ones when `settings` is omitted). Nothing is saved and no Cost is recorded on any Ticket.',
        security: [{ bearerAuth: [] }, { sessionCookie: [] }],
        params: idParamsSchema,
        body: classifierTestBodySchema,
        response: {
          200: classifierTestResponseSchema.describe('What the classifier chose, or why it abstained.'),
          400: errorResponse('The settings failed validation.'),
          404: errorResponse('No Workspace has that id.'),
        },
      },
    },
    async (req) => {
      const saved = await ctx.workspaces.get(req.params.id);
      const draft = req.body.settings ?? {};
      if (draft.modelOptions) assertModelOptionOverlay(draft.modelOptions);
      const { modelOptions, classifierEndpoint, ...plain } = draft;
      const workspace: WorkspaceRow = {
        ...saved,
        ...(Object.fromEntries(Object.entries(plain).filter(([, v]) => v !== undefined)) as Partial<WorkspaceRow>),
        ...(modelOptions === undefined ? {} : { modelOptions: modelOptions === null ? null : JSON.stringify(modelOptions) }),
        ...(classifierEndpoint === undefined ? {} : { classifierEndpoint: classifierEndpoint === null ? null : JSON.stringify(classifierEndpoint) }),
      };
      const outcome = await ctx.routeClassifier.classify({
        workspace,
        title: req.body.title,
        description: req.body.description,
        labels: req.body.labels,
        attemptNumber: 1,
      });
      return {
        outcome: outcome.kind,
        optionId: outcome.kind === 'chosen' ? outcome.option.id : null,
        reason: outcome.reason,
        prompt: outcome.prompt ?? null,
      };
    },
  );
}
