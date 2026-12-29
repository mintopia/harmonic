import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';
import { HARNESS_IDS } from './domain/harness.js';
import { isModelPriced, pricesForHarness } from './domain/pricing.js';
import { unconfiguredHarnessReason } from './domain/route.js';
import { modelChoiceRefusal } from './domain/model-catalog.js';
import { routingLabelIssueMessage, routingLabelIssues, workflowLabelIssues } from './domain/setting-override.js';

export const excludedDirectorySchema = z.string().min(1).refine(
  (path) => path === path.split('/').filter(Boolean).join('/') && !path.includes('\\') && !path.split('/').includes('.') && !path.split('/').includes('..'),
  'excluded directory must be a canonical relative path within the workspace',
);

export const ISOLATION_MODES = ['direct', 'worktree'] as const;
export type IsolationMode = (typeof ISOLATION_MODES)[number];

export const PRIORITIES = ['high', 'normal', 'low'] as const;
export type Priority = (typeof PRIORITIES)[number];


export const modelPriceSchema = z.object({
  input: z.number().nonnegative().meta({ example: 3 }),
  output: z.number().nonnegative().meta({ example: 15 }),
  cacheRead: z.number().nonnegative().meta({ example: 0.3 }),
  cacheWrite: z.number().nonnegative().meta({ example: 3.75 }),
});

export const modelCatalogEntrySchema = z.object({
  id: z.string().min(1).meta({ example: 'sonnet-5' }),
  price: modelPriceSchema.optional(),
  contextWindow: z.number().int().positive().optional().meta({ example: 200000 }),
  /** Priced for Cost but never selectable: the Harness runs it only for its own Subagents (ADR-0061). */
  subagentOnly: z.boolean().optional().meta({ example: false }),
});

export const harnessConfigSchema = z.object({
  /** Command + args spawned to speak ACP on stdio. */
  command: z.string().meta({ example: 'npx' }),
  args: z.array(z.string()).meta({ example: ['@zed-industries/claude-code-acp'] }),
  /** Extra environment for the spawned process (e.g. API keys). */
  env: z
    .record(z.string(), z.string())
    .meta({ example: { ANTHROPIC_API_KEY: '<your-api-key>' } }),
  models: z.array(modelCatalogEntrySchema).superRefine((models, ctx) => {
    const seen = new Set<string>();
    for (const [index, model] of models.entries()) {
      if (seen.has(model.id)) {
        ctx.addIssue({ code: 'custom', path: [index, 'id'], message: 'model ids must be unique within a harness' });
      }
      seen.add(model.id);
    }
  }).meta({ example: [{ id: 'sonnet-5' }, { id: 'opus-4.8' }] }),
  defaultModel: z.string().meta({ example: 'sonnet-5' }),
  cacheWarmSeconds: z.number().int().positive().meta({ example: 300 }),
  /** Unattended ACP permission mode. Omit to use the Harness Adapter default. */
  permissionMode: z.string().optional().meta({ example: 'bypassPermissions' }),
  /**
   * Root of the harness's native session logs, for the per-model usage
   * fallback (Claude Code: ~/.claude/projects). Empty string disables.
   */
  sessionLogDir: z.string().optional().meta({ example: '~/.claude/projects' }),
});


/**
 * A command verifier: an argv-based check (a Workspace's test/lint) run against
 * a frozen candidate in a disposable checkout.
 */
export const verificationCommandSchema = z.object({
  /** Stable identity, independent of argv (which can repeat); assigned once on
   * create when absent (API/UI submit id-less), never regenerated for an item
   * that already has one, never editable. */
  id: z.string().min(1).default(() => randomUUID()).meta({ example: 'cmd-lint' }),
  /** The executable to spawn (argv[0]); args are passed separately, never a shell string. */
  command: z.string().min(1).meta({ example: 'npm' }),
  args: z.array(z.string()).default([]).meta({ example: ['test'] }),
  /** Working directory, relative to the checkout root; omitted runs at the root. */
  cwd: z.string().optional().meta({ example: 'packages/api' }),
  env: z.record(z.string(), z.string()).default({}).meta({ example: { CI: '1' } }),
  /** Hard timeout in seconds; a command that overruns is killed and reads inconclusive. */
  timeoutSeconds: z.number().int().positive().default(600).meta({ example: 600 }),
});
export type VerificationCommand = z.infer<typeof verificationCommandSchema>;

/**
 * An agent critic verifier: a read-only reviewer Harness with its own prompt and
 * model that judges the candidate diff.
 */
export const verificationCriticIdentitySchema = z.object({
  /** Stable identity, independent of `name` (operator-facing, not guaranteed
   * unique); assigned once on create when absent, never regenerated for an item
   * that already has one. */
  id: z.string().min(1).default(() => randomUUID()).meta({ example: 'critic-correctness' }),
  /** Operator-facing label; the critic's row title in settings. */
  name: z.string().default('').meta({ example: 'Correctness' }),
  model: z.string().min(1).meta({ example: 'claude-opus-5' }),
  /** Reviewer Harness; required, with no fallback. `model` must be in this Harness's catalog. */
  harness: z.enum(HARNESS_IDS).meta({ example: 'claude' }),
  /** Hard timeout in seconds for the critic's single review turn; a run that
   * overruns is killed and reads inconclusive. Defaults to 300. */
  timeoutSeconds: z.number().int().positive().default(300).meta({ example: 300 }),
});

export const epicVerificationCriticSchema = verificationCriticIdentitySchema.extend({
  prompt: z
    .string()
    .min(1)
    .meta({ example: 'Review the change against issue {ref}: {title}. Read the code and the issue to decide.' }),
});
export type EpicVerificationCritic = z.infer<typeof epicVerificationCriticSchema>;

/**
 * Additive, id-keyed Workspace overlay entry (ADR-0037): a `global` entry
 * reorders/disables a global verifier by `ref` (its id) without editing it; a
 * `local` entry inlines a Workspace-owned verifier, fully editable.
 */
export function overlayEntrySchema<TItemKey extends string, TItem extends z.ZodType>(
  itemKey: TItemKey,
  itemSchema: TItem,
) {
  return z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('global'), ref: z.string().min(1), enabled: z.boolean() }),
    z.object({ kind: z.literal('local'), enabled: z.boolean(), [itemKey]: itemSchema }) as z.ZodObject<{
      kind: z.ZodLiteral<'local'>;
      enabled: z.ZodBoolean;
    } & { [K in TItemKey]: TItem }>,
  ]);
}

export const verificationCommandOverlayEntrySchema = overlayEntrySchema('command', verificationCommandSchema);
export type VerificationCommandOverlayEntry = z.infer<typeof verificationCommandOverlayEntrySchema>;

export const epicVerificationCriticOverlayEntrySchema = overlayEntrySchema('critic', epicVerificationCriticSchema);
export type EpicVerificationCriticOverlayEntry = z.infer<typeof epicVerificationCriticOverlayEntrySchema>;

/** Overlay array: `null`/absent inherits every global in global order, enabled; a present array is the ordered overlay (ADR-0037). */
export const verificationCommandOverrideSchema = z.array(verificationCommandOverlayEntrySchema);
export const epicVerificationCriticOverrideSchema = z.array(epicVerificationCriticOverlayEntrySchema);

/** One verification stage; commands run before its independent critic list. */
export const verificationStageSchema = <TCritic extends z.ZodType>(criticSchema: TCritic) => z.object({
  commands: z.array(verificationCommandSchema),
  critics: z.array(criticSchema),
});
export const epicVerificationStageSchema = verificationStageSchema(epicVerificationCriticSchema);
export type EpicVerificationStage = z.infer<typeof epicVerificationStageSchema>;

/** Wall-clock is mandatory; tokens and cost are opt-in (null = unset). The effective config is snapshotted onto an Attempt at start. */
export const budgetGuardrailSchema = z.object({
  /** Mandatory wall-clock bound in minutes, scoped to execution/validation/verification. */
  wallClockMinutes: z.number().positive().default(60).meta({ example: 60 }),
  /** Optional cumulative token cap; null = no token limit. */
  tokens: z.number().int().positive().nullable().default(null).meta({ example: 2000000 }),
  /** Optional cost cap in USD; null = no cost limit. Falls back to `tokens` where a model is unpriced. */
  costUsd: z.number().positive().nullable().default(null).meta({ example: 10 }),
});
export type BudgetGuardrail = z.infer<typeof budgetGuardrailSchema>;

/** The configured models a cost cap can't measure: a cost cap with no token fallback needs every model priced. Empty when the cap is measurable. */
export function unpricedModelsForCostCap(
  budget: Pick<BudgetGuardrail, 'costUsd' | 'tokens'>,
  config: Pick<AppConfig, 'harnesses' | 'verify' | 'defaults'>,
): string[] {
  if (budget.costUsd == null || budget.tokens != null) return [];
  const configured = new Set<string>();
  for (const [harnessId, harness] of Object.entries(config.harnesses)) {
    const prices = pricesForHarness(harness);
    for (const m of harness.models) if (!isModelPriced(m.id, prices)) configured.add(`${harnessId}/${m.id}`);
    if (!isModelPriced(harness.defaultModel, prices)) configured.add(`${harnessId}/${harness.defaultModel}`);
  }
  for (const critic of config.verify.epic.preMerge.critics) {
    const harness = config.harnesses[critic.harness];
    if (harness && !isModelPriced(critic.model, pricesForHarness(harness))) configured.add(`${critic.harness}/${critic.model}`);
  }
  return [...configured];
}

/** Must stay free of `'; '`: the API error handler and the settings form's `parseFieldErrors` split `path: message` pairs on it. */
export function costCapMessage(unpriced: string[]): string {
  return `a cost cap with no token fallback requires every configured model to be priced — unpriced: ${unpriced.join(', ')}`;
}

/** Message for a Critic whose Model its own Harness does not list; names both. */
export function criticModelMessage(critic: { name: string; model: string; harness: string }): string {
  return `critic${critic.name ? ` "${critic.name}"` : ''} model '${critic.model}' is not in the ${critic.harness} harness's model list`;
}

export function criticModelIssues(
  verify: Pick<AppConfig, 'verify'>['verify'],
  harnesses: AppConfig['harnesses'],
): Array<{ path: (string | number)[]; message: string }> {
  return verify.epic.preMerge.critics.flatMap((critic, index) => {
    const path = ['verify', 'epic', 'preMerge', 'critics', index, 'model'];
    const refusal = modelChoiceRefusal(harnesses, critic.harness, critic.model);
    if (refusal) return [{ path, message: refusal }];
    const models = harnesses[critic.harness]?.models ?? [];
    if (models.length === 0 || models.some((m) => m.id === critic.model)) return [];
    return [{ path, message: criticModelMessage(critic) }];
  });
}

/** Kept out of `appConfigSchema`, which also runs at boot: a baseline that newly marks a Model must not stop a stored config loading. */
export function modelChoiceIssues(config: AppConfig): Array<{ path: (string | number)[]; message: string }> {
  const { harnesses, chat, classifier } = config;
  const choices: Array<{ path: (string | number)[]; harness: string; model: string | null }> = [
    ...Object.entries(harnesses).map(([id, { defaultModel }]) => ({ path: ['harnesses', id, 'defaultModel'], harness: id, model: defaultModel })),
    { path: ['chat', 'model'], ...chat },
    ...config.routingLabels.map(({ harness, model }, index) => ({ path: ['routingLabels', index, 'model'], harness, model })),
    ...config.modelOptions.map(({ harness, model }, index) => ({ path: ['modelOptions', index, 'model'], harness, model })),
    { path: ['classifier', 'model'], harness: classifier.harness ?? config.defaults.harness, model: classifier.model },
  ];
  const refused = choices.flatMap(({ path, harness, model }) => {
    const message = model === null ? null : modelChoiceRefusal(harnesses, harness, model);
    return message ? [{ path, message }] : [];
  });
  return [...refused, ...criticModelIssues(config.verify, harnesses)];
}

export const EXPORT_STATES = ['done', 'cancelled', 'deleted'] as const;
export type ExportState = (typeof EXPORT_STATES)[number];

export const exportDirectoryPathSchema = z.string().min(1).refine((p) => isAbsolute(p), { message: 'export directory path must be absolute' });

export const exportS3EndpointSchema = z.url().refine(
  (u) => {
    const url = URL.parse(u);
    return url === null || (url.username === '' && url.password === '');
  },
  { message: 'put S3 credentials in accessKeyId/secretAccessKey, not the endpoint URL' },
);

function compiles(source: string): boolean {
  try {
    new RegExp(source, 'g');
    return true;
  } catch {
    return false;
  }
}

export const redactPatternSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, { message: 'redaction pattern id must be lowercase letters, digits and dashes' }),
  regex: z.string().min(1).refine(compiles, { message: 'redaction pattern regex must be a valid regular expression' }),
});
export type RedactPattern = z.infer<typeof redactPatternSchema>;
export const redactPatternsSchema = z.array(redactPatternSchema);

export const routingLabelSchema = z.object({
  label: z.string().trim().min(1).meta({ example: 'reasoning' }),
  harness: z.enum(HARNESS_IDS).meta({ example: 'claude' }),
  /** Empty means the Harness's default model; an unlisted id is accepted, a Subagent only Model is not. */
  model: z.string().meta({ example: 'claude-opus-5-5' }),
});
export type RoutingLabel = z.infer<typeof routingLabelSchema>;

/** Global Routing Labels carry no id, so a `global` overlay entry's `ref` is the lowercased label. */
export const routingLabelOverlayEntrySchema = overlayEntrySchema('routingLabel', routingLabelSchema);
export type RoutingLabelOverlayEntry = z.infer<typeof routingLabelOverlayEntrySchema>;
export const routingLabelOverrideSchema = z.array(routingLabelOverlayEntrySchema);

export const workflowLabelSchema = z.object({
  label: z.string().trim().min(1).meta({ example: 'bug' }),
  workflow: z.string().min(1).meta({ example: 'implement' }),
});
export type WorkflowLabel = z.infer<typeof workflowLabelSchema>;

export const workflowLabelOverlayEntrySchema = overlayEntrySchema('workflowLabel', workflowLabelSchema);
export type WorkflowLabelOverlayEntry = z.infer<typeof workflowLabelOverlayEntrySchema>;
export const workflowLabelOverrideSchema = z.array(workflowLabelOverlayEntrySchema);

export const CLASSIFIER_BACKENDS = ['typesafe', 'openai-compatible', 'harness'] as const;
export const DEFAULT_CLASSIFIER_TIMEOUT_SECONDS = 30;
export const DEFAULT_TYPESAFE_MODEL = 'typesafe/jev-1.13';

export const classifierEndpointSchema = z.object({
  baseUrl: z.url().meta({ example: 'https://api.openai.com/v1' }),
  model: z.string().trim().min(1).meta({ example: 'gpt-5-mini' }),
  /** Name of the ADR-0046 Secret holding the API key; the key itself is never stored here. */
  apiKeySecret: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/, 'a secret name is 1-64 letters, digits, `_`, `.` or `-`').meta({ example: 'CLASSIFIER_API_KEY' }),
});
export type ClassifierEndpoint = z.infer<typeof classifierEndpointSchema>;

export const modelOptionSchema = z.object({
  /** The Model Option's code: what the classifier returns and workflow steps reference. Unique across the global list and a Workspace's local entries. */
  id: z.string().trim().min(1).regex(/^[a-z0-9][a-z0-9-]*$/, { message: 'model option code must be lowercase letters, digits and hyphens' }).meta({ example: 'cheap-fix' }),
  /** Any id: a Harness that is not configured is refused with ADR-0049's wording, not a generic enum error. */
  harness: z.string().trim().min(1).meta({ example: 'claude' }),
  model: z.string().trim().min(1).meta({ example: 'claude-haiku-5-5' }),
  description: z.string().trim().min(1).meta({ example: 'cheap, small fixes' }),
});
export type ModelOption = z.infer<typeof modelOptionSchema>;
export const modelOptionsSchema = z.array(modelOptionSchema);

/** A `global` entry's `ref` is the Global Model Option's id. */
export const modelOptionOverlayEntrySchema = overlayEntrySchema('modelOption', modelOptionSchema);
export type ModelOptionOverlayEntry = z.infer<typeof modelOptionOverlayEntrySchema>;
export const modelOptionOverrideSchema = z.array(modelOptionOverlayEntrySchema);

interface ModelOptionIssue {
  index: number;
  field: 'harness' | 'model';
  message: string;
}

export function modelOptionIssues(options: readonly ModelOption[], harnesses: AppConfig['harnesses']): ModelOptionIssue[] {
  const refused = options.flatMap((option, index): ModelOptionIssue[] => {
    const message = modelChoiceRefusal(harnesses, option.harness, option.model);
    return message ? [{ index, field: 'model', message }] : [];
  });
  return [...unlistedModelOptionIssues(options, harnesses), ...refused];
}

function unlistedModelOptionIssues(options: readonly ModelOption[], harnesses: AppConfig['harnesses']): ModelOptionIssue[] {
  return options.flatMap((option, index): ModelOptionIssue[] => {
    const harness = (harnesses as Record<string, HarnessConfig | undefined>)[option.harness];
    if (!harness) return [{ index, field: 'harness' as const, message: unconfiguredHarnessReason(option.harness, null) }];
    if (harness.models.length > 0 && !harness.models.some((m) => m.id === option.model)) {
      return [{ index, field: 'model' as const, message: `model option '${option.id}' model '${option.model}' is not in the ${option.harness} harness's model list` }];
    }
    return [];
  });
}

export const appConfigSchema = z.object({
  /** Operator-chosen display name; feeds the sidebar heading and browser title. Empty (the default) falls back to "Harmonic". */
  name: z.string().meta({ example: 'Production' }),
  harnesses: z.record(z.enum(HARNESS_IDS), harnessConfigSchema).meta({
    example: {
      claude: {
        command: 'npx',
        args: ['@zed-industries/claude-code-acp'],
        env: {},
        models: [{ id: 'sonnet-5' }, { id: 'opus-4.8' }],
        defaultModel: 'sonnet-5',
        cacheWarmSeconds: 300,
      },
    },
  }),
  defaults: z.object({
    harness: z.enum(HARNESS_IDS).meta({ example: 'claude' }),
    isolationMode: z.enum(ISOLATION_MODES).meta({ example: 'worktree' }),
    priority: z.enum(PRIORITIES).meta({ example: 'normal' }),
    /** Agentic resolve-turns a rebase conflict gets before it escalates; 0 escalates on the first conflict. */
    conflictResolveTurns: z.number().int().min(0).meta({ example: 2 }),
    workflow: z.string().min(1).nullable().meta({ example: null }),
    epicWorkflow: z.string().min(1).nullable().meta({ example: null }),
  }),
  /** Ordered tracker-label → Harness + Model mappings for mirrored Tickets; the first match in list order wins. */
  routingLabels: z.array(routingLabelSchema).meta({ example: [{ label: 'reasoning', harness: 'claude', model: 'claude-opus-5-5' }] }),
  workflowLabels: z.array(workflowLabelSchema).meta({ example: [{ label: 'bug', workflow: 'implement' }] }),
  /** Ordered Model Options the Route Classifier may pick from; a Workspace adds its own on top. */
  modelOptions: modelOptionsSchema.meta({ example: [{ id: 'cheap-fix', harness: 'claude', model: 'claude-haiku-5-5', description: 'cheap, small fixes' }] }),
  /** The default Harness and model a new Conversation starts with; a Workspace stores `null` to inherit. */
  chat: z.object({
    harness: z.enum(HARNESS_IDS).meta({ example: 'claude' }),
    model: z.string().meta({ example: 'claude-sonnet-5' }),
  }),
  /** Folders hidden from the Files browser and directory pickers; seeds each new Workspace's own list. */
  excludedDirectories: z.array(excludedDirectorySchema).meta({ example: ['.git', 'node_modules', 'dist'] }),
  /** `enabled` is the fleet-wide master switch gating every Workspace; `maxConcurrentAttempts` is the Host Ceiling a per-Workspace cap can never exceed. */
  autoRunner: z.object({
    enabled: z.boolean().meta({ example: true }),
    maxConcurrentAttempts: z.number().int().min(1).meta({ example: 3 }),
  }),
  /** `enabled` turns Agent Messages on (off by default); `sendCap` bounds how many one Attempt may send. A Workspace stores `null` to inherit either. */
  agentMessages: z.object({
    enabled: z.boolean().meta({ example: false }),
    sendCap: z.number().int().min(1).meta({ example: 10 }),
  }),
  /** Global defaults for the workflow classifier and the Route Classifier; a Workspace stores `null` to inherit any of them. */
  classifier: z.object({
    workflowEnabled: z.boolean().meta({ example: false }),
    enabled: z.boolean().meta({ example: false }),
    backend: z.enum(CLASSIFIER_BACKENDS).meta({ example: 'harness' }),
    timeoutSeconds: z.number().int().min(1).meta({ example: 30 }),
    typesafeModel: z.string().min(1).meta({ example: DEFAULT_TYPESAFE_MODEL }),
    typesafeSecret: z.string().min(1).nullable().meta({ example: null }),
    harness: z.string().min(1).nullable().meta({ example: null }),
    model: z.string().min(1).nullable().meta({ example: null }),
  }),
  /** Maximum failed implementation attempts before the ticket is escalated. */
  maxAttempts: z.number().int().min(1).meta({ example: 2 }),
  /** Reuse a warm Session into Attempt N+1 while its context occupancy stays
   * below this many tokens; at or above it, start a condensed new Session. A raw
   * token count (not a fraction), so it is independent of the model's window. */
  contextReuseTokenLimit: z.number().int().min(0).meta({ example: 200_000 }),
  editor: z.object({ maxFileSizeBytes: z.number().int().positive().meta({ example: 2_097_152 }) }),
  drive: z.object({
    prompt: z.string().meta({ example: 'Resolve tracker issue #{ref} ({url}).' }),
    unattendedReminder: z.string().meta({ example: 'Task {taskId} is running unattended.' }),
    continuePrompt: z.string().meta({ example: 'Continue Task {taskId}.' }),
    commitNudge: z.string().min(1).meta({ example: 'Commit the completed work now, then finish.' }),
  }),
  /** Operator-editable wrapper around a native Task's prompt (`{prompt}`, `{id}`, `{workingDir}`, `{harness}`, `{model}`); defaults to bare `{prompt}`. */
  taskPrompt: z.string().meta({ example: 'Work on {prompt}.' }),
  pauseMessage: z.string().min(1).meta({ example: 'Please finish the current turn, then pause and wait for further instructions.' }),
  /** End a Conversation with no Turn for this many minutes; 0 disables. Fractional values are allowed. */
  conversationIdleTimeoutMinutes: z.number().nonnegative().meta({ example: 30 }),
  /** Trailing debounce for Working Directory watcher events. */
  fileWatcherDebounceMs: z.number().int().positive().meta({ example: 250 }),
  /** Ordered verifier lists for the Epic verification stage. */
  verify: z.object({
    epic: z.object({ preMerge: epicVerificationStageSchema, resolvePrompt: z.string().min(1), resolveSuffix: z.string().min(1).meta({ example: 'Work in the checked-out integration branch `{branch}`.' }) }),
  }),
  /** `postMergeCheck` runs the verification commands on the merged base tip; the off-switch for slow suites. `conflictPrompt`/`epicConflictPrompt` open a conflict-resolution turn (`{turn}`, `{taskBranch}`, `{baseBranch}`, `{paths}`, `${{ prompts.conflictResolution }}`). */
  merge: z.object({
    postMergeCheck: z.boolean(),
    conflictPrompt: z.string().min(1).meta({ example: '## Merge conflict resolution (turn {turn})\n{paths}' }),
    epicRefreshPrompt: z.string().min(1).meta({ example: '## Epic integration refresh\nMerging {defaultBranch} into {branch} conflicted:\n{detail}' }),
    epicConflictPrompt: z.string().min(1).meta({ example: '## Epic integration merge conflict resolution (turn {turn})\n{paths}' }),
  }),
  /**
   * `budget` = the wall-clock/token/cost caps; `progress` toggles the stall/loop detector;
   * `toolTimeoutMinutes` bounds any single tool call (the stall detector suspends itself while one is outstanding);
   * `promptInactivityTimeoutMinutes` bounds an ACP prompt turn by silence, suspended while a tool call is outstanding, always on.
   */
  guardrails: z.object({
    budget: budgetGuardrailSchema,
    progress: z.boolean(),
    toolTimeoutMinutes: z.number().positive(),
    promptInactivityTimeoutMinutes: z.number().positive(),
  }),
  /** Optional Archive retention caps; both off (null) by default. */
  archive: z.object({
    retain: z.object({
      days: z.number().int().positive().nullable().meta({ example: 30 }),
      maxTotalMB: z.number().positive().nullable().meta({ example: 10240 }),
    }),
  }),
  /** Task Archive export on a terminal state; `directory.path` is where per-Task tarballs are written. */
  export: z.object({
    enabled: z.boolean().meta({ example: false }),
    includeStates: z.array(z.enum(EXPORT_STATES)).meta({ example: ['done', 'cancelled', 'deleted'] }),
    directory: z.object({
      path: exportDirectoryPathSchema.nullable().meta({ example: '/srv/harmonic-exports' }),
    }),
    /** S3-compatible Export Destination; enabled when `bucket` is set. Credentials fall back to the AWS default chain unless both keys are set. */
    s3: z.object({
      endpoint: exportS3EndpointSchema.nullable().meta({ example: 'https://s3.eu-west-2.amazonaws.com' }),
      region: z.string().min(1).nullable().meta({ example: 'eu-west-2' }),
      bucket: z.string().min(1).nullable().meta({ example: 'harmonic-exports' }),
      prefix: z.string().meta({ example: 'harmonic/' }),
      forcePathStyle: z.boolean().meta({ example: false }),
      accessKeyId: z.string().min(1).nullable().meta({ example: null }),
      secretAccessKey: z.string().min(1).nullable().meta({ example: null }),
    }),
    /** Extra patterns applied on top of the baseline redaction set when building an Export. */
    redact: z.object({
      patterns: redactPatternsSchema.meta({ example: [{ id: 'internal-host', regex: 'corp\\.example\\.internal' }] }),
    }),
  }),
}).superRefine((config, ctx) => {
  for (const [id, harness] of Object.entries(config.harnesses)) {
    if (harness.models.length > 0 && !harness.models.some((model) => model.id === harness.defaultModel)) {
      ctx.addIssue({
        code: 'custom',
        path: ['harnesses', id, 'defaultModel'],
        message: `defaultModel must be one of the harness's models`,
      });
    }
  }
  const chatHarness = config.harnesses[config.chat.harness];
  if (chatHarness && chatHarness.models.length > 0 && !chatHarness.models.some((model) => model.id === config.chat.model)) {
    ctx.addIssue({
      code: 'custom',
      path: ['chat', 'model'],
      message: `chat model must be one of the ${config.chat.harness} harness's models`,
    });
  }
  for (const issue of routingLabelIssues(config.routingLabels)) {
    ctx.addIssue({
      code: 'custom',
      path: ['routingLabels', issue.index, 'label'],
      message: routingLabelIssueMessage(issue, config.routingLabels[issue.index]?.label ?? ''),
    });
  }
  for (const issue of workflowLabelIssues(config.workflowLabels)) {
    ctx.addIssue({
      code: 'custom',
      path: ['workflowLabels', issue.index, 'label'],
      message: routingLabelIssueMessage(issue, config.workflowLabels[issue.index]?.label ?? ''),
    });
  }
  const seenOptionIds = new Set<string>();
  config.modelOptions.forEach((option, index) => {
    if (seenOptionIds.has(option.id)) ctx.addIssue({ code: 'custom', path: ['modelOptions', index, 'id'], message: `model option code '${option.id}' is already used` });
    seenOptionIds.add(option.id);
  });
  for (const issue of unlistedModelOptionIssues(config.modelOptions, config.harnesses)) {
    ctx.addIssue({ code: 'custom', path: ['modelOptions', issue.index, issue.field], message: issue.message });
  }
  const unpriced = unpricedModelsForCostCap(config.guardrails.budget, config);
  if (unpriced.length > 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['guardrails', 'budget', 'costUsd'],
      message: costCapMessage(unpriced),
    });
  }
});

export type AppConfig = z.infer<typeof appConfigSchema>;
export type HarnessConfig = z.infer<typeof harnessConfigSchema>;

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

const baselinePath = fileURLToPath(new URL('./baseline.yaml', import.meta.url));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function missingBaselineFields(raw: unknown, resolved: unknown, path = ''): string[] {
  if (Array.isArray(resolved)) return Array.isArray(raw) ? [] : [path];
  if (!isRecord(resolved)) return [];
  if (!isRecord(raw)) return [path || '<root>'];
  return Object.entries(resolved).flatMap(([key, value]) => {
    const fieldPath = path ? `${path}.${key}` : key;
    if (!(key in raw)) return [fieldPath];
    return missingBaselineFields(raw[key], value, fieldPath);
  });
}

export function loadBaselineConfig(path: string = baselinePath): AppConfig {
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid Harmonic baseline file at ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const config = appConfigSchema.parse(raw);
    const missing = missingBaselineFields(raw, config);
    if (missing.length > 0) throw new Error(`missing required defaults: ${missing.join(', ')}`);
    return config;
  } catch (err) {
    throw new Error(`Invalid Harmonic baseline file at ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const baseline = loadBaselineConfig();

export const AUTO_MODEL_SENTINEL = baseline.harnesses.copilot.defaultModel;

export function baselineConfig(): AppConfig {
  return structuredClone(baseline);
}

interface LegacyModelData {
  prices: Record<string, unknown>;
  modelInfo: Record<string, unknown>;
}

function legacyFields({ prices, modelInfo }: LegacyModelData, id: string): { price?: unknown; contextWindow?: number } {
  const info = isRecord(modelInfo[id]) ? modelInfo[id] : {};
  return {
    ...(isRecord(prices[id]) ? { price: prices[id] } : {}),
    ...(typeof info.contextWindow === 'number' ? { contextWindow: info.contextWindow } : {}),
  };
}

type LegacyMergeMode = 'fill-gaps' | 'replace';

function withLegacyFields(model: unknown, legacy: LegacyModelData, mode: LegacyMergeMode): unknown {
  const entry = typeof model === 'string' ? { id: model } : model;
  if (!isRecord(entry) || typeof entry.id !== 'string') return entry;
  const fillable = Object.entries(legacyFields(legacy, entry.id)).filter(([key]) => mode === 'replace' || entry[key] === undefined);
  return { ...entry, ...Object.fromEntries(fillable) };
}

function migrateHarnessCatalog(
  models: readonly unknown[],
  mode: LegacyMergeMode,
  legacy: LegacyModelData,
  legacyModelIds: ReadonlySet<string>,
): { catalog: unknown[]; needsMigration: boolean } {
  const catalog = models.map((model) => withLegacyFields(model, legacy, mode));
  for (const modelId of legacyModelIds) {
    if (catalog.some((entry) => isRecord(entry) && entry.id === modelId)) continue;
    catalog.push({ id: modelId, ...legacyFields(legacy, modelId) });
  }
  const needsMigration =
    models.some((model) => typeof model === 'string') ||
    (legacyModelIds.size > 0 && catalog.some((model, index) => model !== models[index]));
  return { catalog, needsMigration };
}

function migrateLegacyModelCatalogs(base: AppConfig, overrides: unknown): unknown {
  if (!isRecord(overrides)) return overrides;
  const migrated = structuredClone(overrides);
  const prices = isRecord(migrated.prices) ? migrated.prices : {};
  const modelInfo = isRecord(migrated.modelInfo) ? migrated.modelInfo : {};
  const legacy: LegacyModelData = { prices, modelInfo };
  const legacyModelIds = new Set([...Object.keys(prices), ...Object.keys(modelInfo)]);
  const harnesses = isRecord(migrated.harnesses) ? migrated.harnesses : {};

  for (const [id, baseHarness] of Object.entries(base.harnesses)) {
    const override = harnesses[id];
    if (override !== undefined && !isRecord(override)) continue;
    const overrideModels: unknown[] | undefined = Array.isArray(override?.models) ? override.models : undefined;
    const models: readonly unknown[] = overrideModels ?? baseHarness.models;
    const { catalog, needsMigration } = migrateHarnessCatalog(models, overrideModels !== undefined ? 'fill-gaps' : 'replace', legacy, legacyModelIds);
    if (needsMigration) harnesses[id] = { ...override, models: catalog };
  }
  if (Object.keys(harnesses).length > 0) migrated.harnesses = harnesses;
  delete migrated.prices;
  delete migrated.modelInfo;
  return migrated;
}

export function mergeConfig(base: AppConfig, overrides?: DeepPartial<AppConfig>): AppConfig {
  if (!overrides) return base;
  const merge = (a: any, b: any, path: readonly string[] = []): any => {
    if (b === undefined) return a;
    if (isModelCatalogPath(path) && Array.isArray(a) && isRecord(b)) {
      return mergeModelCatalog(a, b);
    }
    if (b === null || typeof b !== 'object' || Array.isArray(b)) return b;
    if (a === null || typeof a !== 'object' || Array.isArray(a)) return b;
    const out: any = { ...a };
    for (const key of Object.keys(b)) out[key] = merge(a[key], b[key], [...path, key]);
    return out;
  };
  return appConfigSchema.parse(merge(base, migrateLegacyModelCatalogs(base, overrides)));
}

function isModelCatalogPath(path: readonly string[]): boolean {
  return path[0] === 'harnesses' && path[2] === 'models';
}

/** Apply the id-keyed patch that persists a harness model catalog. */
function mergeModelCatalog(base: unknown[], patch: Record<string, unknown>): unknown[] {
  const baseline = new Map(
    base.flatMap((model) => isRecord(model) && typeof model.id === 'string' ? [[model.id, model] as const] : []),
  );
  const merged = base.flatMap((model) => {
    if (!isRecord(model) || typeof model.id !== 'string') return [model];
    const change = patch[model.id];
    if (change === null) return [];
    return [isRecord(change) ? mergeModelEntry(model, change, model.id) : model];
  });
  for (const [id, change] of Object.entries(patch)) {
    if (baseline.has(id) || change === null || !isRecord(change)) continue;
    merged.push(mergeModelEntry({}, change, id));
  }
  return merged;
}

function mergeModelEntry(base: Record<string, unknown>, patch: Record<string, unknown>, id: string): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base, id };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'id') continue;
    if (value === null) {
      delete merged[key];
    } else if (isRecord(value) && isRecord(merged[key])) {
      const nested = mergeModelEntry(merged[key], value, '');
      delete nested.id;
      merged[key] = nested;
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

export function defaultDataDir(): string {
  return process.env.HARMONIC_DATA_DIR ?? join(homedir(), '.harmonic');
}
