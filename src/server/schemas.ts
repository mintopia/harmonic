import { z } from 'zod';
import {
  ATTEMPT_STATES,
  WORKFLOW_STEP_OUTCOMES,
  CONVERSATION_STATES,
} from '../db/schema.js';
import { listResponse } from './pagination.js';
import { attemptClassifierSchema } from '../domain/task-routing.js';
import { trackerRef } from '../tracker/adapter.js';

/** A tracker ref path param, branded at the boundary so handlers never cast. */
export const trackerRefParam = (example: string) => z.string().min(1).transform(trackerRef).meta({ example });

/** The `{ error: { code, message, id? } }` envelope every error response uses — see app.ts's error handler. */
export const errorResponseSchema = z
  .object({
    error: z.object({
      code: z.string().meta({ example: 'not_found' }),
      message: z.string().meta({ example: 'no task with id 4821' }),
      issues: z.array(z.object({ message: z.string(), line: z.number().int(), column: z.number().int() })).optional().describe('Present on a refused YAML save: each problem with its 1-based line and column.'),
      id: z.string().optional().describe('Present on 500 responses: a reference to grep for in the server logs.').meta({ example: 'req-2a' }),
    }),
  })
  .meta({ id: 'ErrorResponse' });

/** The error envelope with a per-status description; `.describe()` on a registered schema keeps the `$ref`, and fastify-swagger reads the description as the response's own. */
export const errorResponse = (description: string) => errorResponseSchema.describe(description);

/** The trivial `{ ok: true }` body returned by actions with nothing else to report. */
export const okResponseSchema = z
  .object({ ok: z.literal(true) })
  .meta({ id: 'OkResponse', example: { ok: true } });

/** A numeric `:id` path param, coerced from the route string. */
export const idParamsSchema = z.object({ id: z.coerce.number().int().meta({ example: 4821 }) });

/** The dollar value of Usage, derived on read from the live price table (domain/pricing.ts `Cost`). */
export const costSchema = z
  .object({
    /** Sum over priced models; null when nothing could be priced. */
    totalUsd: z.number().nullable().meta({ example: 0.52 }),
    /** $ per model; null for models without a price entry. */
    byModel: z.record(z.string(), z.number().nullable()).meta({ example: { 'sonnet-5': 0.52 } }),
    /** True when any tokens in the aggregate could not be priced. */
    incomplete: z.boolean().meta({ example: false }),
  })
  .meta({ id: 'Cost' });

export const stepRunOutputsSchema = z
  .object({
    stdout: z.string().meta({ example: 'ok\n' }),
    exitCode: z.number().int().nullable().meta({ example: 0 }),
    baseSha: z.string().optional().meta({ description: 'Rebase: the base the branch was rebased onto.' }),
    conflictedFiles: z.array(z.string()).optional().meta({ description: 'Rebase or merge: files left in conflict.' }),
    url: z.string().optional().meta({ description: 'Publish: the PR or MR URL.' }),
    number: z.number().int().optional().meta({ description: 'Publish: the PR or MR number.' }),
    pullRequests: z.array(z.object({ repo: z.string(), url: z.string(), number: z.number().int().optional() })).optional().meta({ description: 'Publish: every PR or MR opened, one per changed repo; set only when several repos changed. `url` and `number` are then the first one\'s.' }),
    branch: z.string().optional().meta({ description: 'Publish: the branch pushed.' }),
    verdict: z.enum(['pass', 'fail', 'inconclusive']).optional().meta({ description: 'Critic: its verdict.' }),
    reason: z.string().optional().meta({ description: 'Critic: why.' }),
    findings: z.array(z.string()).optional().meta({ description: 'Critic: the findings.' }),
    checkpoint: z
      .object({
        branch: z.string().meta({ example: 'harmonic/task-42' }),
        sha: z.string().nullable().meta({ description: 'The commit the Ticket branch was pushed at; null when the push failed.', example: '3f2a9c1' }),
        forced: z.boolean().meta({ description: 'True when the push rewrote history already on the remote, as after a rebase.', example: false }),
        unchanged: z.boolean().meta({ description: 'True when the step left the branch where the previous checkpoint put it.', example: false }),
        files: z.number().int().optional().meta({ description: 'How many files this step\'s commits changed against the previous remote tip; absent when unchanged or unknown.', example: 6 }),
        error: z.string().optional().meta({ description: 'Why the push failed.' }),
        childRepos: z
          .array(
            z.object({
              path: z.string().meta({ description: 'The Child Repo\'s path within the Home Repo.', example: 'packages/shared' }),
              sha: z.string().nullable().meta({ description: 'The commit the Ticket branch was pushed at in this Child Repo; null when the push failed.', example: '7be03d1' }),
              forced: z.boolean().meta({ description: 'True when the push rewrote history already on the remote.', example: false }),
              files: z.number().int().optional().meta({ description: 'How many files this step\'s commits changed in this Child Repo; absent when unknown.', example: 2 }),
              error: z.string().optional().meta({ description: 'Why the push failed.' }),
            }),
          )
          .optional()
          .meta({ description: 'Child Repos this checkpoint pushed new commits in or failed to push; absent when there are none. The fields above are the Home Repo\'s.' }),
      })
      .optional()
      .meta({ description: 'The checkpoint push after a step that ran in a Kubernetes pod; absent for steps that ran locally.' }),
  })
  .meta({ description: 'Secret values are masked.', id: 'StepRunOutputs' });

/** One execution of one workflow step within an Attempt. */
export const stepRunSchema = z
  .object({
    id: z.number().int().meta({ example: 73 }),
    attemptId: z.number().int().nullable().meta({ example: 19 }),
    stepId: z.string().meta({ example: 'verify' }),
    action: z.string().meta({ description: '`run` for a `run:` step, else the `uses:` action.', example: 'run' }),
    kind: z.enum(['rebase', 'agent', 'check', 'critic', 'publish', 'tracker', 'cleanup', 'marker']).meta({ example: 'check' }),
    pass: z.number().int().nullable().meta({ description: 'The `attempts:` block Pass this run belongs to, 1-based; null outside the block.', example: 1 }),
    position: z.number().int().meta({ example: 2 }),
    state: z.enum([...WORKFLOW_STEP_OUTCOMES, 'running', 'interrupted']).meta({ description: '`running` has neither outcome nor end time; `interrupted` has an end time but no outcome.', example: 'pass' }),
    outcome: z.enum(WORKFLOW_STEP_OUTCOMES).nullable().meta({ example: 'pass' }),
    summary: z.string().nullable().meta({ example: 'command exited 0' }),
    detail: z.string().nullable().meta({ description: 'What the step runs: the command, the Prompt Library name of an agent step, or the model of a critic.', example: 'npm test' }),
    condition: z.string().nullable().meta({ description: 'The step\'s `if:` expression.', example: null }),
    outputs: stepRunOutputsSchema,
    hasPrompt: z.boolean().meta({ description: 'Read the prompt from `GET /api/step-runs/:id/prompt`.', example: false }),
    sessionRowId: z.number().int().nullable().meta({ description: 'The Session an agent or critic step ran in.', example: 12 }),
    harness: z.string().nullable().meta({ example: 'claude' }),
    model: z.string().nullable().meta({ example: 'claude-opus-5-5' }),
    cost: costSchema.nullable(),
    startedAt: z.number().meta({ example: 1784032140000 }),
    endedAt: z.number().nullable().meta({ example: 1784032200000 }),
  })
  .meta({ id: 'StepRun' });

/** One implementation-to-verification iteration and its ordered work rows. */
export const attemptSchema = z
  .object({
    id: z.number().meta({ example: 19 }),
    taskId: z.number().meta({ example: 4821 }),
    number: z.number().int().positive().meta({ example: 1 }),
    state: z.enum(ATTEMPT_STATES).meta({ example: 'passed' }),
    startedAt: z.number().meta({ example: 1784032020000 }),
    endedAt: z.number().nullable().meta({ example: 1784032200000 }),
    /** The failure feedback this attempt closed with — what the next attempt was told to fix. */
    feedback: z.string().nullable().meta({ example: 'The rate limiter must be shared across workers.' }),
    /** Why this attempt handed the ticket to a human (its `escalate` settle fact); null unless it escalated. */
    escalationReason: z.string().nullable().meta({ example: 'escalated to human: verification failed after 3 attempt(s)' }),
    /** The folder this Attempt's agent worked in (its managed worktree); null in direct mode, where the Task's own working directory applies. */
    workingDir: z.string().nullable().meta({ example: '/opt/harmonic/worktrees/task-4821' }),
    continuation: z.object({
      path: z.enum(['continued-session', 'new-session-condensed']),
      reason: z.enum(['continued-within-limits', 'context-tokens', 'session-cold', 'missing-context-tokens', 'missing-warm-window']),
      contextTokens: z.number().nullable(),
      contextReuseTokenLimit: z.number(),
      lastActiveAt: z.number(),
      lastActiveAgeMs: z.number(),
      warmWindowMs: z.number().nullable(),
    }).nullable(),
    /** The Harness and Model this Attempt started on; null for Attempts that predate the record. */
    harness: z.string().nullable().meta({ example: 'claude' }),
    model: z.string().nullable().meta({ example: 'claude-opus-5-5' }),
    /** The Route Classifier's decision for this Attempt; null when it was not consulted. */
    classifier: attemptClassifierSchema
      .nullable()
      .meta({ example: { kind: 'routed', optionId: 'opus-deep', reason: 'Cross-cutting refactor; needs deep reasoning.' } }),
    /** The Route Classifier call's own Cost and the Models it ran on, separate from the Attempt's Cost; null when the call reported no usage. */
    routing: z.object({ cost: costSchema.nullable(), models: z.array(z.string()) }).nullable(),
    /** This Attempt's step runs, in execution order. */
    stepRuns: z.array(stepRunSchema),
  })
  .meta({ id: 'Attempt' });

/** The ticket timeline shape shared by REST and the WebSocket firehose; the firehose omits the REST-only `total`. */
export const attemptTimelineResponseSchema = listResponse('attempts', attemptSchema)
  .meta({ id: 'AttemptTimelineResponse' })
  .describe('Ordered attempt timeline, with each attempt task and its outcome.');

/** Per-model token counters (execution/usage.ts `ModelUsage`) — the four counters Cost prices. */
export const modelUsageSchema = z
  .object({
    inputTokens: z.number().meta({ example: 18240 }),
    outputTokens: z.number().meta({ example: 3610 }),
    cacheReadTokens: z.number().meta({ example: 26400 }),
    cacheWriteTokens: z.number().meta({ example: 1200 }),
    /** Harness-native spend units (e.g. Copilot AI Units); absent when the harness has none. */
    aiUnits: z.number().optional().meta({ example: 12 }),
  })
  .meta({ id: 'ModelUsage' });

/** Output-token attribution for a tool or the no-tool reasoning bucket. */
export const toolTokenUsageSchema = z.object({
  outputTokens: z.number().meta({ example: 3610 }),
  /** API-equivalent output cost; absent when that turn's model was unpriced. */
  cost: z.number().optional().meta({ example: 0.05415 }),
});

/** Usage aggregate for an Attempt or a rolled-up set of Attempts (execution/usage.ts `AttemptUsage`). */
export const attemptUsageSchema = z
  .object({
    /** Per-model breakdown (session-log fallback; ACP only reports aggregates). */
    models: z.record(z.string(), modelUsageSchema).meta({
      example: {
        'sonnet-5': { inputTokens: 18240, outputTokens: 3610, cacheReadTokens: 26400, cacheWriteTokens: 1200 },
      },
    }),
    /** Per-agent-type breakdown (root session + each Subagent type); absent when the harness parsed no Process Tree. */
    agents: z
      .record(z.string(), modelUsageSchema)
      .optional()
      .meta({
        example: {
          root: { inputTokens: 40120, outputTokens: 5200, cacheReadTokens: 60300, cacheWriteTokens: 2400 },
        },
      }),
    /** Output tokens + API-equivalent cost attributed from parsed turns. Absent
     * when this harness did not expose enough turn-level evidence. */
    toolTokens: z.record(z.string(), toolTokenUsageSchema).optional(),
    /** Parsed output from turns that called no tool. */
    reasoning: toolTokenUsageSchema.optional(),
    /** Aggregate token counts; null when no source reported tokens. */
    totals: modelUsageSchema.extend({ totalTokens: z.number().meta({ example: 49450 }).nullable() }).nullable(),
    /** Tool-call tallies from the Attempt's events. */
    toolCalls: z.record(z.string(), z.number()).meta({ example: { read: 14, edit: 6, bash: 3 } }),
    source: z.enum(['acp', 'session-log', 'combined']).nullable().meta({ example: 'acp' }),
  })
  .meta({ id: 'AttemptUsage' });

/** One Attempt as a fleet-Timeline span: its lane (harness), outcome, cost, and the window it occupied. */
export const timelineAttemptSchema = z
  .object({
    taskId: z.number().int().meta({ example: 4821 }),
    attemptId: z.number().int().meta({ example: 19 }),
    number: z.number().int().positive().meta({ example: 1 }),
    title: z.string().meta({ example: 'Rate-limit ACP reconnect' }),
    harness: z.string().meta({ example: 'claude' }),
    model: z.string().meta({ example: 'claude-opus-4-8' }),
    state: z.enum(ATTEMPT_STATES).meta({ example: 'passed' }),
    trackerRef: z.string().nullable().meta({ example: '470' }),
    startedAt: z.number().meta({ example: 1784032020000 }),
    /** null while the Attempt is still running; the client extends its bar to now. */
    endedAt: z.number().nullable().meta({ example: 1784032200000 }),
    /** Frozen Cost for a finished Attempt; null while running or when nothing was priceable. */
    cost: costSchema.nullable(),
    workspace: z.object({
      id: z.number().int().meta({ example: 1 }),
      name: z.string().meta({ example: 'Harmonic' }),
      color: z.string().meta({ example: '#3AA0FA' }),
    }),
  })
  .meta({ id: 'TimelineAttempt' });

export const timelineResponseSchema = z
  .object({
    attempts: z.array(timelineAttemptSchema),
    from: z.number().meta({ example: 1784000000000 }),
    to: z.number().meta({ example: 1784086400000 }),
  })
  .meta({ id: 'TimelineResponse' })
  .describe('Every task Attempt whose run window overlaps [from, to], optionally scoped to one Workspace — the fleet Timeline lanes.');

/**
 * One node of a Process Tree (execution/usage.ts `ProcessNode`): the root
 * Attempt/Conversation session or a recursive Subagent. Recursive via a Zod-4
 * lazy getter on `children`; `usage` is the node's *own* tokens (roll-ups
 * sum the subtree).
 */
export const processNodeSchema = z
  .object({
    /** Harness session/subagent id (root: the Attempt's sessionId). */
    id: z.string().meta({ example: 'sess_01H8X…' }),
    /** Subagent agentType, or a label for the root process. */
    name: z.string().meta({ example: 'root' }),
    /** Model serving this node's calls (its price bucket in a roll-up). */
    model: z.string().meta({ example: 'sonnet-5' }),
    /** This node's own token usage, excluding its children. */
    usage: modelUsageSchema,
    /** Latest context-window fill for this node; null when unknown. */
    contextTokens: z.number().nullable().meta({ example: 48210 }),
    /** Most-recent native tool name for this node; null when unavailable. */
    lastTool: z.string().nullable().meta({ example: 'Read' }),
    status: z.enum(['active', 'inactive', 'hidden']).meta({ example: 'active' }),
    /** 0 for the root; +1 per Subagent nesting level. */
    depth: z.number().meta({ example: 0 }),
    /** A Subagent's spawning tool-use id — the drill-in frame key; null for the root. */
    toolUseId: z.string().nullable().meta({ example: 'toolu_01H8X…' }),
    get children() {
      return z.array(processNodeSchema);
    },
  })
  .meta({ id: 'ProcessNode' });

/** One live process in the Activity snapshot: an in-flight Attempt or a warm Conversation. A Conversation has no live tailer, so its `tree`/`activity` are null. */
export const activityProcessSchema = z
  .object({
    type: z.enum(['attempt', 'chat']).meta({ example: 'attempt' }),
    /** The Attempt's id (type `attempt`), else null. */
    attemptId: z.number().nullable().meta({ example: 4821 }),
    /** The Conversation's id (type `chat`), else null. */
    conversationId: z.number().nullable().meta({ example: null }),
    /** The owning Task's id (type `attempt`), else null. */
    taskId: z.number().nullable().meta({ example: 512 }),
    /** Display title: an Attempt's Task prompt first line, a Conversation's title. */
    title: z.string().meta({ example: 'Add the Activity rail view' }),
    workspaceId: z.number().meta({ example: 1 }),
    /** The owning Workspace's name — the view spans Workspaces. */
    workspaceName: z.string().meta({ example: 'harmonic' }),
    /** One of config.ts's HARNESS_IDS; stored as plain text. */
    harness: z.string().meta({ example: 'claude' }),
    model: z.string().meta({ example: 'sonnet-5' }),
    /** A running Attempt's AttemptState, or a warm Conversation's ConversationState. */
    state: z.enum([...ATTEMPT_STATES, ...CONVERSATION_STATES]).meta({ example: 'running' }),
    /** Isolation Mode ('direct' | 'worktree', config.ts ISOLATION_MODES); always 'direct' for a Conversation. Stored as plain text. */
    isolation: z.string().meta({ example: 'worktree' }),
    /** Epoch ms the process started; the client derives elapsed from it. */
    startedAt: z.number().meta({ example: 1784032260000 }),
    /** The mirrored issue's tracker ref (an Attempt's Task); null on native Tasks and Conversations. */
    trackerRef: z.string().nullable().meta({ example: '51' }),
    /** The mirrored issue's tracker URL; null on native Tasks, Conversations, or before a poll. */
    trackerUrl: z.string().nullable().meta({ example: 'https://github.com/mintopia/harmonic/issues/55' }),
    /** True when the Task is escalated; always false for a Conversation. */
    escalated: z.boolean().meta({ example: false }),
    /** Rolled-up Usage; null before any tokens are reported. */
    usage: attemptUsageSchema.nullable(),
    /** Root session's latest context-window fill; null when unknown. */
    contextTokens: z.number().nullable().meta({ example: 48210 }),
    /** The model's configured context window; null when unconfigured (percentage suppressed). */
    contextWindow: z.number().nullable().meta({ example: 200000 }),
    /** One-line "what the agent is doing now" (Attempts only); null otherwise. */
    activity: z.string().nullable().meta({ example: 'Editing src/foo.ts' }),
    /** The process's Process Tree (Attempts only); null for a Conversation. */
    tree: processNodeSchema.nullable(),
    /** Cost derived from Usage on read; null when nothing could be priced. */
    cost: costSchema.nullable(),
  })
  .meta({ id: 'ActivityProcess' });

/** One recurring, centrally registered Scheduled Job. */
export const scheduledJobSchema = z
  .object({
    jobKey: z.string().meta({ example: 'session-retirement:global' }),
    name: z.string().meta({ example: 'Session retirement drain' }),
    workspaceId: z.number().nullable().meta({ example: null }),
    intervalMs: z.number().int().positive().meta({ example: 300000 }),
    status: z.enum(['active', 'disabled']).meta({ example: 'active' }),
    lastRunAt: z.number().nullable().meta({ example: 1784032260000 }),
    lastStatus: z.enum(['ok', 'error']).nullable().meta({ example: 'ok' }),
    lastDurationMs: z.number().int().nonnegative().nullable().meta({ example: 124 }),
    lastError: z.string().nullable().meta({ example: null }),
    /** The OTel span id of the Job's most recent firing this process; null before its first run since boot. */
    lastOperationSpanId: z.string().nullable().meta({ example: 'a1b2c3d4e5f60718' }),
    nextRunAt: z.number().nullable().meta({ example: 1784032560000 }),
  })
  .meta({ id: 'ScheduledJob' });

export const unsavedCloneSchema = z
  .object({
    path: z.string().meta({ example: 'vendor/lib' }),
    reason: z.string().meta({ example: '1 unpushed commit' }),
  })
  .meta({ id: 'UnsavedClone' });

export const worktreeInventorySchema = z
  .object({
    id: z.string().meta({ example: 'WzEsIi9kYXRhL3dvcmt0cmVlcy90YXNrLTQyIl0' }),
    path: z.string().meta({ example: '/data/worktrees/task-42' }),
    workspaceId: z.number().meta({ example: 1 }),
    branch: z.string().nullable().meta({ example: 'harmonic/task-42' }),
    subject: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('task'), taskId: z.number(), title: z.string() }),
      z.object({ kind: z.literal('epic'), epicRef: z.string(), title: z.string() }),
    ]).nullable(),
    sizeBytes: z.number().int().nonnegative().nullable().meta({ example: 1048576 }),
    dirty: z.boolean().nullable().meta({ example: false }),
    changeCount: z.number().int().nonnegative().nullable().meta({ example: 3 }),
    unsavedClones: z.array(unsavedCloneSchema).readonly(),
    state: z.enum(['Active', 'Stale', 'Dirty', 'Unreadable', 'Orphan', 'Missing']).meta({ example: 'Active' }),
  })
  .meta({ id: 'WorktreeInventoryEntry' });

/** One live or recently-completed Operation, recursive through `children`. */
export const operationSchema = z
  .object({
    type: z.string().meta({ example: 'tracker.poll' }),
    name: z.string().meta({ example: 'harmonic.tracker.poll' }),
    traceId: z.string().meta({ example: '0af7651916cd43dd8448eb211c80319c' }),
    spanId: z.string().meta({ example: 'b7ad6b7169203331' }),
    parentSpanId: z.string().nullable().meta({ example: null }),
    attributes: z.record(z.string(), z.unknown()).meta({ example: { 'tracker.name': 'github' } }),
    startedAt: z.number().meta({ example: 1784032260000 }),
    endedAt: z.number().nullable().meta({ example: null }),
    status: z.object({ code: z.number(), message: z.string().nullable() }),
    get children() {
      return z.array(operationSchema);
    },
  })
  .meta({ id: 'Operation' });

const exportDestinationSchema = z.enum(['directory', 's3']).meta({ example: 's3' });

export const exportRetrySchema = z
  .object({
    count: z.number().int().nonnegative().meta({ example: 1, description: 'Scheduled retries already made.' }),
    max: z.number().int().positive().meta({ example: 3 }),
    nextRetryAt: z.string().nullable().meta({ example: '2026-09-30T12:12:07.000Z' }),
    exhausted: z.boolean().meta({ description: 'No further scheduled retry; only Export again can deliver.', example: false }),
  })
  .meta({ id: 'ExportRetry' });

export const exportDestinationStatusSchema = z
  .object({
    destination: exportDestinationSchema,
    location: z.string().nullable().meta({ example: 's3://acme-audit/harmonic/', description: 'Where the Destination is currently configured to deliver; null if no longer configured.' }),
    status: z.enum(['succeeded', 'failed']),
    lastAttemptAt: z.string().meta({ example: '2026-09-30T11:42:11.000Z' }),
    file: z.string().nullable().meta({ description: 'Delivered path or key; null while failed.' }),
    error: z.string().nullable().meta({ example: 'AccessDenied: s3:PutObject' }),
    retry: exportRetrySchema.nullable().meta({ description: 'Present only while the Destination is failed.' }),
  })
  .meta({ id: 'ExportDestinationStatus' });

export const exportSummarySchema = z
  .object({
    name: z.string().nullable().meta({ example: '412-GH-398-done-2026-09-30T11-42-07Z.tar.gz' }),
    disposition: z.string().meta({ example: 'done' }),
    builtAt: z.string().meta({ example: '2026-09-30T11:42:07.000Z' }),
    bytes: z.number().int().nonnegative().nullable(),
    partial: z.boolean().meta({ description: 'Built from surviving records; some transcripts unavailable.' }),
    redactions: z.record(z.string(), z.number()).nullable().meta({ example: { 'github-token': 3 } }),
    destinations: z.array(exportDestinationStatusSchema),
  })
  .meta({ id: 'ExportSummary' });

export const taskExportStatusSchema = z
  .object({
    exportable: z.boolean().meta({ description: 'True once the Task is done or cancelled.' }),
    latest: exportSummarySchema.nullable(),
    earlier: z.array(exportSummarySchema).meta({ description: 'Previous Exports, newest first.' }),
  })
  .meta({ id: 'TaskExportStatus' });

export const taskExportAgainResponseSchema = z
  .object({
    outcomes: z.array(
      z.object({
        destination: exportDestinationSchema,
        status: z.enum(['succeeded', 'failed']),
        file: z.string().nullable(),
        error: z.string().nullable(),
      }),
    ),
    export: taskExportStatusSchema,
  })
  .meta({ id: 'TaskExportAgainResponse' });
