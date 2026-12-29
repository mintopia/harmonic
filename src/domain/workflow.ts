import { LineCounter, parseDocument } from 'yaml';
import { z } from 'zod';
import { DomainError, type ErrorIssue } from './errors.js';
import { conditionBody, ExpressionError, findInterpolations, parseExpression, type ExpressionRef } from './workflow-expression.js';

export const WORKFLOW_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
export const VAR_NAME_PATTERN = /^[a-z][a-zA-Z0-9_-]{0,63}$/;

export const WORKFLOW_ACTIONS = ['rebase', 'agent', 'verify', 'command', 'critic', 'merge', 'open-pr', 'artifact', 'post-merge-check', 'close-ticket', 'comment', 'cleanup'] as const;

export const WORKFLOW_SUBJECTS = ['ticket', 'epic'] as const;
export const BUNDLED_EPIC_WORKFLOW = 'epic';
export const FALLBACK_WORKFLOWS: readonly string[] = ['implement', 'research', BUNDLED_EPIC_WORKFLOW];
export type WorkflowSubject = (typeof WORKFLOW_SUBJECTS)[number];

const stepIdSchema = z.string().regex(WORKFLOW_NAME_PATTERN, 'a step id starts with a lowercase letter and holds lowercase letters, digits, - or _');

const leafStepSchema = z
  .object({
    id: stepIdSchema,
    run: z.string().min(1).optional(),
    uses: z.enum(WORKFLOW_ACTIONS).optional(),
    with: z.record(z.string(), z.unknown()).optional(),
    if: z.string().min(1).optional(),
    runs_on: z.string().min(1).optional(),
    image: z.string().min(1).optional(),
  })
  .strict();

const stepSchema = leafStepSchema.extend({ parallel: z.array(leafStepSchema).min(1, 'a parallel group needs at least one step').optional() }).strict();

const workflowSchema = z
  .object({
    name: z.string().regex(WORKFLOW_NAME_PATTERN, 'a name starts with a lowercase letter and holds lowercase letters, digits, - or _ (max 64)'),
    description: z.string(),
    subject: z.enum(WORKFLOW_SUBJECTS).optional(),
    runs_on: z.string().min(1).optional(),
    image: z.string().min(1).optional(),
    vars: z.record(z.string().regex(VAR_NAME_PATTERN, 'a var name starts with a lowercase letter and holds letters, digits, - or _'), z.union([z.string(), z.number(), z.boolean()])).optional(),
    steps: z.array(z.unknown()).min(1, 'a workflow needs at least one step'),
    cleanup: z.array(stepSchema).optional(),
  })
  .strict();

const KEY_ALIASES: Readonly<Record<string, string>> = { retries: 'attempts', retry: 'attempts', tries: 'attempts', when: 'if', condition: 'if', action: 'uses', command: 'run', name: 'id' };

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row.push(Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    prev = row;
  }
  return prev[b.length]!;
}

export function didYouMean(input: string, candidates: readonly string[]): string | undefined {
  const alias = KEY_ALIASES[input];
  if (alias !== undefined && candidates.includes(alias)) return alias;
  let best: { name: string; distance: number } | undefined;
  for (const name of candidates) {
    const distance = editDistance(input.toLowerCase(), name.toLowerCase());
    if (distance <= 2 && (best === undefined || distance < best.distance)) best = { name, distance };
  }
  return best?.name;
}

const withHint = (message: string, input: string, candidates: readonly string[]): string => {
  const hint = didYouMean(input, candidates);
  return hint === undefined ? message : `${message} (did you mean ${hint}?)`;
};

const STEP_KEYS = ['id', 'run', 'uses', 'with', 'if', 'runs_on', 'image', 'parallel'] as const;
const TOP_KEYS = ['name', 'description', 'subject', 'runs_on', 'image', 'vars', 'steps', 'cleanup'] as const;

const unknownKey = (key: string, candidates: readonly string[]): string => withHint(`unknown key: ${key}`, key, candidates);

const valueAt = (root: unknown, path: readonly PropertyKey[]): unknown => path.reduce<unknown>((value, key) => (isRecord(value) || Array.isArray(value) ? (value as Record<PropertyKey, unknown>)[key] : undefined), root);

const actionHint = (message: string, raw: unknown): string => (typeof raw === 'string' ? withHint(message, raw, WORKFLOW_ACTIONS) : message);

interface Problem {
  path: PropertyKey[];
  message: string;
  key?: true;
  offset?: number;
}

export interface WorkflowStepDefinition {
  id: string;
  run?: string | undefined;
  uses?: (typeof WORKFLOW_ACTIONS)[number] | undefined;
  with?: Record<string, unknown> | undefined;
  if?: string | undefined;
  runs_on?: string | undefined;
  image?: string | undefined;
  parallel?: readonly WorkflowStepDefinition[] | undefined;
}

export const MAX_ATTEMPTS_LIMIT = 20;

export interface AttemptsBlock {
  /** The literal number, or the `${{ vars.NAME }}` text resolved against the vars at run time. */
  readonly max: string | number;
  /** The block's steps are `steps.slice(start, end)`. */
  readonly start: number;
  readonly end: number;
}

export interface WorkflowDefinition {
  readonly name: string;
  readonly description: string;
  readonly subject: WorkflowSubject;
  /** Every step in execution order, the `attempts:` block's steps included. */
  readonly steps: readonly WorkflowStepDefinition[];
  readonly attempts: AttemptsBlock;
  readonly cleanup?: readonly WorkflowStepDefinition[] | undefined;
  /** The Execution Target the whole workflow runs on; absent means `local`. */
  readonly runsOn?: string | undefined;
  readonly image?: string | undefined;
  readonly vars: Readonly<Record<string, string | number | boolean>>;
}

/** Parses and validates workflow YAML, throwing a `validation` DomainError whose issues carry 1-based line and column. */
/** `lenient` skips the `with:` key rules added after workflows were first stored, so a saved or pinned workflow keeps running. */
export function parseWorkflow(text: string, options: { lenient?: boolean } = {}): WorkflowDefinition {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, prettyErrors: false });
  const at = (offset: number): { line: number; column: number } => {
    const pos = lineCounter.linePos(offset);
    return { line: pos.line, column: pos.col };
  };
  const issues: ErrorIssue[] = doc.errors.map((e) => ({ message: e.message.split('\n')[0]!, ...at(e.pos[0]) }));
  if (issues.length === 0) {
    const parsed = workflowSchema.safeParse(doc.toJS());
    const shaped = parsed.success ? layout(parsed.data) : undefined;
    const invariants: Problem[] = parsed.success && shaped ? [...shaped.problems, ...stepInvariants(shaped.located, parsed.data, options.lenient === true), ...expressionProblems(shaped.located, parsed.data, doc, text)] : [];
    const js: unknown = doc.toJS();
    const problems: Problem[] = parsed.success
      ? invariants
      : parsed.error.issues.flatMap((i): Problem[] =>
          i.code === 'unrecognized_keys'
            ? i.keys.map((k) => ({ path: [...i.path, k], message: unknownKey(k, i.path.length === 0 ? TOP_KEYS : i.path.length === 2 && i.path[0] === 'steps' ? [...STEP_KEYS, 'attempts'] : STEP_KEYS), key: true }))
            : [{ path: i.path, message: i.path[i.path.length - 1] === 'uses' ? actionHint(i.message, valueAt(js, i.path)) : i.message }],
        );
    for (const problem of problems) {
      const node = problem.offset ?? (problem.key ? keyOffset(doc, problem.path) : nearestNode(doc, problem.path));
      issues.push({ message: problem.message, ...at(node ?? 0) });
    }
  }
  if (issues.length > 0) {
    throw new DomainError('validation', `workflow refused: ${issues.map((i) => `${i.line}:${i.column} ${i.message}`).join('; ')}`, issues);
  }
  const definition = workflowSchema.parse(doc.toJS());
  const { located, block } = layout(definition);
  return { name: definition.name, description: definition.description, subject: definition.subject ?? 'ticket', cleanup: definition.cleanup, runsOn: definition.runs_on, image: definition.image, vars: definition.vars ?? {}, steps: located.map((l) => l.step), attempts: block! };
}

export interface ModelChecks {
  optionUsable: (code: string) => boolean | Promise<boolean>;
  /** Why the Model cannot be chosen on the Harness, or null when it can. */
  modelRefusal: (harness: string, model: string) => string | null;
}

/** Checks the `option:` code, or the `harness:` and `model:` pair, of every agent and critic step. A step naming only a Model is checked when it runs, once its Harness is known. */
export async function stepModelProblems(text: string, checks: ModelChecks): Promise<void> {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, prettyErrors: false });
  const found: { path: PropertyKey[]; with: Record<string, unknown> }[] = [];
  const walk = (node: unknown, path: PropertyKey[]): void => {
    if (Array.isArray(node)) node.forEach((child, i) => walk(child, [...path, i]));
    else if (isRecord(node)) {
      const withBlock = node.with;
      if ((node.uses === 'agent' || node.uses === 'critic') && isRecord(withBlock)) found.push({ path: [...path, 'with'], with: withBlock });
      for (const [key, child] of Object.entries(node)) walk(child, [...path, key]);
    }
  };
  walk(doc.toJS(), []);
  const issues: ErrorIssue[] = [];
  const report = (path: PropertyKey[], message: string): void => {
    const node = doc.getIn(path, true) as { range?: [number, number, number] | null } | undefined;
    const pos = lineCounter.linePos(node?.range?.[0] ?? 0);
    issues.push({ message, line: pos.line, column: pos.col });
  };
  for (const { path, with: { option, harness, model } } of found) {
    if (typeof option === 'string' && !(await checks.optionUsable(option))) {
      report([...path, 'option'], `model option '${option}' is not defined, or is disabled, in the global list and every Workspace`);
    }
    const refusal = typeof harness === 'string' && typeof model === 'string' ? checks.modelRefusal(harness, model) : null;
    if (refusal) report([...path, 'model'], refusal);
  }
  if (issues.length > 0) throw new DomainError('validation', `workflow refused: ${issues.map((i) => `${i.line}:${i.column} ${i.message}`).join('; ')}`, issues);
}

/** Every `runs_on:` in the workflow text with its path, in document order. */
function runsOnRefs(root: unknown): { path: PropertyKey[]; target: string }[] {
  const found: { path: PropertyKey[]; target: string }[] = [];
  const visit = (node: unknown, path: PropertyKey[]): void => {
    if (!isRecord(node)) return;
    if (typeof node.runs_on === 'string') found.push({ path: [...path, 'runs_on'], target: node.runs_on });
    if (Array.isArray(node.parallel)) node.parallel.forEach((child, i) => visit(child, [...path, 'parallel', i]));
  };
  if (!isRecord(root)) return found;
  visit(root, []);
  for (const key of ['steps', 'cleanup'] as const) {
    const list = root[key];
    if (!Array.isArray(list)) continue;
    list.forEach((step, i) => {
      if (isRecord(step) && isRecord(step.attempts) && Array.isArray(step.attempts.steps)) step.attempts.steps.forEach((inner, j) => visit(inner, [key, i, 'attempts', 'steps', j]));
      else visit(step, [key, i]);
    });
  }
  return found;
}

export function stepRunsInWorkspace(step: Pick<WorkflowStepDefinition, 'uses' | 'run'>): boolean {
  return step.uses === 'rebase' || step.uses === 'agent' || step.uses === 'critic' || (step.run !== undefined && (step.uses === undefined || step.uses === 'command'));
}

export function stepTarget(step: Pick<WorkflowStepDefinition, 'runs_on'>, workflowRunsOn: string | undefined): string {
  return step.runs_on ?? workflowRunsOn ?? 'local';
}

export function workflowIsMixed(text: string): boolean {
  return definitionIsMixed(parseWorkflow(text, { lenient: true }));
}

function splitParallelGroup(text: string): string | undefined {
  const workflow = parseWorkflow(text, { lenient: true });
  return [...workflow.steps, ...(workflow.cleanup ?? [])].find((step) => step.parallel && new Set(step.parallel.filter(stepRunsInWorkspace).map((child) => stepTarget(child, workflow.runsOn))).size > 1)?.id;
}

export function definitionIsMixed(workflow: WorkflowDefinition): boolean {
  const targets = new Set<string>();
  const visit = (step: WorkflowStepDefinition): void => {
    if (step.parallel) step.parallel.forEach(visit);
    else if (stepRunsInWorkspace(step)) targets.add(stepTarget(step, workflow.runsOn));
  };
  [...workflow.steps, ...(workflow.cleanup ?? [])].forEach(visit);
  return targets.has('local') && targets.size > 1;
}

export interface TargetCheck {
  /** True when `name` is `local` or a defined Execution Target. */
  known: (name: string) => boolean | Promise<boolean>;
  repositoryLessWorkspaces?: () => string[] | Promise<string[]>;
  /** Names of `direct`-mode Workspaces that would run workflow `name` as their default or through a Workflow Label. */
  directWorkspaces: () => string[] | Promise<string[]>;
}

/** Refuses an unknown `runs_on:` target, and a Kubernetes target when a `direct`-mode Workspace would use the workflow. */
export async function targetProblems(text: string, check: TargetCheck): Promise<void> {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, prettyErrors: false });
  const issues: ErrorIssue[] = [];
  let direct: string[] | undefined;
  for (const { path, target } of runsOnRefs(doc.toJS())) {
    let message: string | undefined;
    if (!(await check.known(target))) message = `runs_on: unknown Execution Target '${target}'`;
    else if (target !== 'local') {
      direct ??= await check.directWorkspaces();
      if (direct.length > 0) message = `runs_on: Kubernetes Execution Target '${target}' is not available to Workspace ${direct.map((n) => `'${n}'`).join(', ')} in direct mode, which would use this workflow as its default or through a Workflow Label. Switch the Workspace to worktree Isolation Mode first.`;
    }
    if (message === undefined) continue;
    const node = doc.getIn(path, true) as { range?: [number, number, number] | null } | undefined;
    const pos = lineCounter.linePos(node?.range?.[0] ?? 0);
    issues.push({ message, line: pos.line, column: pos.col });
  }
  if (issues.length > 0) throw new DomainError('validation', `workflow refused: ${issues.map((i) => `${i.line}:${i.column} ${i.message}`).join('; ')}`, issues);
  const split = splitParallelGroup(text);
  if (split !== undefined) throw new DomainError('validation', `workflow refused: parallel group '${split}' runs its steps on different Execution Targets; split it so each group runs on one target`);
  if (check.repositoryLessWorkspaces && workflowIsMixed(text)) {
    const bare = await check.repositoryLessWorkspaces();
    if (bare.length > 0) {
      throw new DomainError('validation', `workflow refused: ${mixedWorkflowReason(bare.map((n) => `'${n}'`).join(', '))} It would use this workflow as its default or through a Workflow Label.`);
    }
  }
}

export const mixedWorkflowReason = (workspaces: string): string =>
  `a workflow mixing local and Kubernetes steps needs a Code Repository, because the steps hand over through the Ticket branch on the remote. Workspace ${workspaces} has none. Add a Code Repository in Workspace settings first.`;

/** The distinct targets the workflow-level and step-level `runs_on:` name. */
export function workflowRunsOn(text: string): string[] {
  return [...new Set(runsOnRefs(parseDocument(text).toJS()).map((r) => r.target))];
}

interface Located {
  step: WorkflowStepDefinition;
  path: PropertyKey[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const MAX_RULE = `a whole number from 1 to ${MAX_ATTEMPTS_LIMIT}`;
const MAX_VAR = /^vars\.([a-z][a-zA-Z0-9_-]*)$/;

export function resolveAttemptsMax(max: string | number, vars: Readonly<Record<string, string | number | boolean>>): { ok: true; value: number } | { ok: false; message: string } {
  let value: unknown = max;
  if (typeof max === 'string') {
    const spans = findInterpolations(max);
    const name = spans.length === 1 && max.trim() === max.slice(spans[0]!.start, spans[0]!.end) ? MAX_VAR.exec(spans[0]!.source)?.[1] : undefined;
    if (name === undefined) return { ok: false, message: `attempts.max must be ${MAX_RULE} or a single \${{ vars.NAME }}` };
    value = vars[name];
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value);
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_ATTEMPTS_LIMIT) return { ok: false, message: `attempts.max var ${name} must be ${MAX_RULE}, not ${String(value ?? 'unset')}` };
    return { ok: true, value: value as number };
  }
  if (!Number.isInteger(value) || max < 1 || max > MAX_ATTEMPTS_LIMIT) return { ok: false, message: `attempts.max must be ${MAX_RULE}, not ${String(max)}` };
  return { ok: true, value: max };
}

function layout(wf: z.infer<typeof workflowSchema>): { located: Located[]; block: AttemptsBlock | undefined; problems: Problem[] } {
  const problems: Problem[] = [];
  const located: Located[] = [];
  const blocks: number[] = [];
  let block: AttemptsBlock | undefined;
  const addStep = (raw: unknown, path: PropertyKey[]): void => {
    if (isRecord(raw) && 'attempts' in raw) {
      problems.push({ path: [...path, 'attempts'], message: 'attempts: blocks cannot be nested', key: true });
      return;
    }
    const parsed = stepSchema.safeParse(raw);
    if (parsed.success) located.push({ step: parsed.data, path });
    else problems.push(...stepProblems(parsed.error.issues, path, raw));
  };
  wf.steps.forEach((raw, i) => {
    const path: PropertyKey[] = ['steps', i];
    if (!isRecord(raw) || !('attempts' in raw)) return addStep(raw, path);
    blocks.push(i);
    if (blocks.length > 1) return;
    const extra = Object.keys(raw).filter((k) => k !== 'attempts');
    for (const key of extra) problems.push({ path: [...path, key], message: `unknown key: ${key}`, key: true });
    const body = raw.attempts;
    if (!isRecord(body)) {
      problems.push({ path: [...path, 'attempts'], message: 'attempts needs max and steps' });
      return;
    }
    for (const key of Object.keys(body).filter((k) => k !== 'max' && k !== 'steps')) problems.push({ path: [...path, 'attempts', key], message: unknownKey(key, ['max', 'steps']), key: true });
    const max = body.max;
    const inner = body.steps;
    if (typeof max !== 'number' && typeof max !== 'string') problems.push({ path: [...path, 'attempts', 'max'], message: `attempts.max must be ${MAX_RULE} or a single \${{ vars.NAME }}` });
    else {
      const resolved = resolveAttemptsMax(max, wf.vars ?? {});
      if (!resolved.ok) problems.push({ path: [...path, 'attempts', 'max'], message: resolved.message });
    }
    if (!Array.isArray(inner) || inner.length === 0) {
      problems.push({ path: [...path, 'attempts', 'steps'], message: 'an attempts: block needs at least one step' });
      return;
    }
    const start = located.length;
    inner.forEach((entry, j) => addStep(entry, [...path, 'attempts', 'steps', j]));
    if (typeof max === 'number' || typeof max === 'string') block = { max, start, end: located.length };
  });
  if (blocks.length === 0) problems.push({ path: ['steps'], message: 'a workflow needs exactly one attempts: block, found none' });
  if (blocks.length > 1) problems.push({ path: ['steps', blocks[1]!], message: `a workflow needs exactly one attempts: block, found ${blocks.length}` });
  return { located, block, problems };
}

function stepProblems(issues: z.core.$ZodIssue[], path: PropertyKey[], raw: unknown): Problem[] {
  const keys: readonly string[] = path.length === 2 && path[0] === 'steps' ? [...STEP_KEYS, 'attempts'] : STEP_KEYS;
  const misspelledKey = issues.some((i) => i.code === 'unrecognized_keys');
  return issues.filter((i) => !(misspelledKey && i.path.length === 1 && i.path[0] === 'id' && valueAt(raw, i.path) === undefined)).flatMap((i): Problem[] =>
    i.code === 'unrecognized_keys'
      ? i.keys.map((k) => ({ path: [...path, ...i.path, k], message: unknownKey(k, keys), key: true }))
      : [{ path: [...path, ...i.path], message: i.path[i.path.length - 1] === 'uses' ? actionHint(i.message, valueAt(raw, i.path)) : i.message }],
  );
}

const agentWithSchema = z
  .object({
    prompt: z.string().min(1).optional(),
    option: z.string().min(1).optional(),
    harness: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    continueAttempts: z.number().int().min(0).optional(),
    continuePrompt: z.string().min(1).optional(),
  })
  .strict();

export type AgentStepWith = z.infer<typeof agentWithSchema>;

export function agentStepWith(input: unknown): AgentStepWith | null {
  const parsed = agentWithSchema.safeParse(input ?? {});
  return parsed.success ? parsed.data : null;
}

const criticWithSchema = z
  .object({
    prompt: z.string('a critic needs its own prompt').min(1),
    option: z.string().min(1).optional(),
    harness: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.option !== undefined) return;
    if (value.harness === undefined) ctx.addIssue({ code: 'custom', path: ['harness'], message: 'a critic needs its own harness (or an option)' });
    if (value.model === undefined) ctx.addIssue({ code: 'custom', path: ['model'], message: 'a critic needs its own model (or an option)' });
  });

export type CriticStepWith = z.infer<typeof criticWithSchema>;

export function criticStepWith(input: unknown): CriticStepWith | null {
  const parsed = criticWithSchema.safeParse(input ?? {});
  return parsed.success ? parsed.data : null;
}

const emptyWithSchema = z.object({}).strict();
const postMergeCheckWithSchema = z.object({ run: z.string().min(1).optional() }).strict();
const EMPTY_WITH_ACTIONS: ReadonlySet<string> = new Set(['verify', 'rebase', 'merge', 'cleanup', 'artifact']);
const withKeys = (schema: z.ZodType): string[] => (schema instanceof z.ZodObject ? Object.keys(schema.shape) : []);

function withProblems(path: PropertyKey[], schema: z.ZodType, input: unknown): Problem[] {
  const parsed = schema.safeParse(input ?? {});
  if (parsed.success) return [];
  return parsed.error.issues.flatMap((issue): Problem[] =>
    issue.code === 'unrecognized_keys'
      ? issue.keys.map((key) => ({ path: [...path, 'with', key], message: unknownKey(key, withKeys(schema)), key: true }))
      : [{ path: [...path, 'with', ...issue.path], message: `with.${issue.path.join('.')}: ${issue.message}` }],
  );
}

const PARALLEL_ACTIONS: ReadonlySet<string> = new Set(['critic', 'command']);

function allLocated(located: Located[], wf: z.infer<typeof workflowSchema>): Located[] {
  return [...located, ...(wf.cleanup ?? []).map((step, i) => ({ step, path: ['cleanup', i] as PropertyKey[] }))];
}

interface StepCheck {
  step: WorkflowStepDefinition;
  path: PropertyKey[];
  group: string | undefined;
  lenient: boolean;
}

const hasOneForm = ({ step }: StepCheck): boolean => [step.run, step.uses, step.parallel].filter((form) => form !== undefined).length === 1;

const STEP_RULES: ((check: StepCheck) => Problem[])[] = [
  (c) => (hasOneForm(c) ? [] : [{ path: c.path, message: `step ${c.step.id} needs exactly one of run, uses or parallel` }]),
  (c) => (c.step.with !== undefined && c.step.uses === undefined ? [{ path: [...c.path, 'with'], message: 'with is only valid beside uses' }] : []),
  (c) => (c.step.uses === 'agent' ? withProblems(c.path, agentWithSchema, c.step.with) : []),
  ({ step, path, group }) =>
    group !== undefined && step.uses !== undefined && !PARALLEL_ACTIONS.has(step.uses)
      ? [{ path: [...path, 'uses'], message: `${step.uses} cannot run inside parallel group ${group}: only critic and command steps run together` }]
      : [],
  (c) => (c.step.uses === 'critic' ? withProblems(c.path, criticWithSchema, c.step.with) : []),
  (c) => (!c.lenient && c.step.uses === 'post-merge-check' ? withProblems(c.path, postMergeCheckWithSchema, c.step.with) : []),
  (c) => (!c.lenient && c.step.uses !== undefined && EMPTY_WITH_ACTIONS.has(c.step.uses) ? withProblems(c.path, emptyWithSchema, c.step.with) : []),
  optionExclusiveProblems,
];

function optionExclusiveProblems({ step, path }: StepCheck): Problem[] {
  if (step.uses !== 'agent' && step.uses !== 'critic') return [];
  const withBlock = step.with;
  if (withBlock?.option === undefined) return [];
  return ['harness', 'model']
    .filter((key) => withBlock[key] !== undefined)
    .map((key) => ({ path: [...path, 'with', key], message: `with.option cannot be combined with with.${key}: an option names its own harness and model`, key: true }));
}

function stepInvariants(located: Located[], wf: z.infer<typeof workflowSchema>, lenient: boolean): Problem[] {
  const problems: Problem[] = [];
  const seen = new Set<string>();
  const check = (step: WorkflowStepDefinition, path: PropertyKey[], group?: string): void => {
    if (seen.has(step.id)) problems.push({ path: [...path, 'id'], message: `duplicate step id: ${step.id}` });
    seen.add(step.id);
    const ctx: StepCheck = { step, path, group, lenient };
    for (const rule of STEP_RULES) problems.push(...rule(ctx));
  };
  for (const { step, path } of allLocated(located, wf)) {
    check(step, path);
    step.parallel?.forEach((child, j) => check(child, [...path, 'parallel', j], step.id));
  }
  return problems;
}

function nearestNode(doc: ReturnType<typeof parseDocument>, path: PropertyKey[]): number | undefined {
  const keys = path.map((p) => (typeof p === 'symbol' ? String(p) : p));
  for (let n = keys.length; n >= 0; n--) {
    const node = doc.getIn(keys.slice(0, n), true) as { range?: [number, number, number] | null } | undefined;
    if (node?.range) return node.range[0];
  }
  return undefined;
}

function keyOffset(doc: ReturnType<typeof parseDocument>, path: PropertyKey[]): number | undefined {
  const keys = path.map((p) => (typeof p === 'symbol' ? String(p) : p));
  const parent = doc.getIn(keys.slice(0, -1), true) as { items?: { key?: { value?: unknown; range?: [number, number, number] | null } }[] } | undefined;
  return parent?.items?.find((pair) => pair.key?.value === keys.at(-1))?.key?.range?.[0];
}

const TICKET_FIELDS = ['title', 'body', 'labels', 'ref', 'origin'];
const ATTEMPT_FIELDS = ['number', 'previousVerdict', 'failureReason'];
const WORKSPACE_FIELDS = ['id', 'name'];

const FLAT_ROOT_FIELDS: ReadonlyMap<string | undefined, string[]> = new Map([
  ['ticket', TICKET_FIELDS],
  ['attempt', ATTEMPT_FIELDS],
  ['workspace', WORKSPACE_FIELDS],
]);
const OUTPUT_SUBFIELDS: ReadonlySet<string> = new Set(['stdout', 'exitCode']);

function badStepReference(ref: string[], earlier: Set<string>): string | undefined {
  const [, name, field, sub] = ref;
  const unknown = `unknown reference ${ref.join('.')}`;
  if (name === undefined || !earlier.has(name)) return `steps.${name ?? ''} is not an earlier step`;
  if (field === 'outcome') return ref.length > 3 ? unknown : undefined;
  if (field === 'outputs') return ref.length > 4 || (sub !== undefined && !OUTPUT_SUBFIELDS.has(sub)) ? unknown : undefined;
  return `steps.${name} has outcome and outputs, not ${field ?? ''}`.trimEnd();
}

function badReference(ref: string[], earlier: Set<string>, declared: Set<string>): string | undefined {
  const [root, name] = ref;
  const flat = FLAT_ROOT_FIELDS.get(root);
  if (flat) return name !== undefined && flat.includes(name) && ref.length === 2 ? undefined : `unknown reference ${ref.join('.')}`;
  if (root === 'vars') return name !== undefined && declared.has(name) && ref.length === 2 ? undefined : `unknown var ${name ?? ''}`.trim();
  if (root === 'secrets') return name !== undefined && ref.length === 2 ? undefined : 'secrets needs a name: secrets.NAME';
  if (root === 'steps') return badStepReference(ref, earlier);
  return `unknown reference ${ref.join('.')}`;
}

function expressionProblems(located: Located[], wf: z.infer<typeof workflowSchema>, doc: ReturnType<typeof parseDocument>, text: string): Problem[] {
  const problems: Problem[] = [];
  const declared = new Set(Object.keys(wf.vars ?? {}));
  const earlier = new Set<string>();
  const check = (path: PropertyKey[], source: string): void => {
    const nodeStart = nearestNode(doc, path) ?? 0;
    const origin = Math.max(text.indexOf(source, nodeStart), nodeStart);
    const at = (offset: number): number => origin + offset;
    let refs: ExpressionRef[];
    try {
      refs = parseExpression(source).refs;
    } catch (error) {
      if (!(error instanceof ExpressionError)) throw error;
      problems.push({ path, message: `invalid expression: ${error.message}`, offset: at(error.offset) });
      return;
    }
    for (const ref of refs) {
      const message = badReference(ref.path, earlier, declared);
      if (message !== undefined) problems.push({ path, message, offset: at(ref.offset) });
    }
  };
  const checkText = (path: PropertyKey[], value: string): void => {
    for (const span of findInterpolations(value)) check(path, span.source);
  };
  const checkStep = (step: WorkflowStepDefinition, path: PropertyKey[]): void => {
    if (step.if !== undefined) check([...path, 'if'], conditionBody(step.if).source);
    if (step.run !== undefined) checkText([...path, 'run'], step.run);
    for (const [key, value] of Object.entries(step.with ?? {})) if (typeof value === 'string') checkText([...path, 'with', key], value);
  };
  for (const { step, path } of allLocated(located, wf)) {
    checkStep(step, path);
    step.parallel?.forEach((child, j) => checkStep(child, [...path, 'parallel', j]));
    for (const child of step.parallel ?? []) earlier.add(child.id);
    earlier.add(step.id);
  }
  return problems;
}
