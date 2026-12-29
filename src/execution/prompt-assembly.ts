import { findInterpolations, interpolate, type ExpressionContext } from '../domain/workflow-expression.js';
import { CRITIC_VERDICT_CONTRACT, READ_ONLY_RESTRAINT, type EnginePrompts } from '../domain/bundled-prompts.js';
import { HOME_REPO_PATH, type TaskRepo } from '../db/schema.js';
import type { ClassifierInput } from '../domain/route-classifier.js';
import { codeIndexRepoGuidance, expandIncludes, fillTemplate, renderPrompt } from './prompt-template.js';

const criticRole = (prompts: EnginePrompts): string => renderPrompt('criticRole', prompts, { readOnlyRestraint: READ_ONLY_RESTRAINT });

const harnessLabel = (harness: string): string => harness.charAt(0).toUpperCase() + harness.slice(1);

export const composePauseMessage = (template: string, prompts: EnginePrompts): string => expandIncludes(template, prompts);

export interface PeerEntry {
  taskId: number;
  harness: string;
  text: string;
}

/** Names the sending Task so the Agent never mistakes it for an operator instruction. */
export function peerFrame(sender: { id: number; harness: string }, text: string, prompts: EnginePrompts): string {
  return renderPrompt('peerLiveMessage', prompts, { taskId: sender.id, harness: harnessLabel(sender.harness), text });
}

function peerMessagesSection(held: readonly PeerEntry[], prompts: EnginePrompts): string {
  const entries = held.map((entry) =>
    renderPrompt('peerMessage', prompts, { taskId: entry.taskId, harness: harnessLabel(entry.harness), text: entry.text }),
  );
  return renderPrompt('peerMessages', prompts, { messages: entries.join('\n\n') });
}

export function composePeerContext(held: readonly PeerEntry[], prompts: EnginePrompts): string {
  const parts: string[] = [];
  if (held.length > 0) parts.push(peerMessagesSection(held, prompts));
  parts.push(renderPrompt('peerLine', prompts));
  return parts.join('\n\n');
}

export interface AttemptPromptInput {
  opening: string;
  seed: string | undefined;
  /** `replace-all`: a steer into an already-open Attempt sends only the operator message. `append`: it follows the opening. */
  seedMode: 'replace-all' | 'append';
  /** Replaces the opening when an operator seed starts a fresh Session with prior context. */
  freshSessionContext: string | null;
  heal: { attempt: number; reason: string; output: string } | undefined;
  condensed: string | null;
  peerText: string;
  rebaseConflict: boolean;
  codeIndexRepoId: string | null;
}

export function composeAttemptPrompt(input: AttemptPromptInput, prompts: EnginePrompts): string {
  const operatorSection = (seed: string) => renderPrompt('operatorMessage', prompts, { seed });
  const { seed, heal } = input;
  let text = input.opening;
  let condensed: string | null = null;
  if (seed !== undefined && !heal) {
    if (input.seedMode === 'replace-all') text = operatorSection(seed);
    else text = `${input.freshSessionContext ?? text}\n\n${operatorSection(seed)}`;
  } else if (heal) {
    text = `${text}\n\n${renderPrompt('selfHeal', prompts, { attempt: heal.attempt, reason: heal.reason, output: heal.output })}`;
    condensed = input.condensed;
    if (seed !== undefined) text = `${text}\n\n${operatorSection(seed)}`;
  } else {
    condensed = input.condensed;
  }
  if (input.peerText) text = `${text}\n\n${input.peerText}`;
  if (input.rebaseConflict) text = `${text}\n\n${renderPrompt('rebaseConflict', prompts)}`;
  if (condensed) text = `${text}\n\n${condensed}`;
  if (input.codeIndexRepoId) text = `${text}${codeIndexRepoGuidance(input.codeIndexRepoId, prompts)}`;
  return text;
}

export interface ConflictPromptContext {
  turn: number;
  baseBranch: string;
  taskBranch: string;
  unmergedPaths: string[];
  baseDir: string;
}

const expandAndFill = (template: string, prompts: EnginePrompts, fields: Record<string, string | number>): string =>
  fillTemplate(expandIncludes(template, prompts), fields);

/** Render a conflict-resolution turn prompt from its configured template, expanding included prompts and filling the merge placeholders. */
export function renderConflictPrompt(template: string, prompts: EnginePrompts, ctx: ConflictPromptContext): string {
  return expandAndFill(template, prompts, {
    turn: ctx.turn,
    taskBranch: ctx.taskBranch,
    baseBranch: ctx.baseBranch,
    baseDir: ctx.baseDir,
    paths: ctx.unmergedPaths.map((path) => `- ${path}`).join('\n'),
  });
}

export function renderEpicRefreshPrompt(
  template: string,
  prompts: EnginePrompts,
  ctx: { defaultBranch: string; branch: string; detail: string; worktreePath: string },
): string {
  return expandAndFill(template, prompts, {
    defaultBranch: ctx.defaultBranch,
    branch: ctx.branch,
    detail: ctx.detail,
    baseDir: ctx.worktreePath,
    // The Conflict resolution prompt merges baseBranch into taskBranch; a refresh merges the default branch into the Epic branch.
    baseBranch: ctx.branch,
    taskBranch: ctx.defaultBranch,
  });
}

const FINDINGS_NOTE ='You may add an optional "findings" key to that object: an array of short strings, one per concrete problem you found.';

export const PROMPT_SEGMENT_SOURCES = ['operator', 'engine'] as const;

export interface PromptSegment {
  source: (typeof PROMPT_SEGMENT_SOURCES)[number];
  label: string;
  text: string;
}

export const PROMPT_STEP_KINDS = ['agent', 'critic'] as const;
export type PromptStepKind = (typeof PROMPT_STEP_KINDS)[number];

export function assembleStepPrompt(kind: PromptStepKind, prompt: string, prompts: EnginePrompts): PromptSegment[] {
  const operator: PromptSegment = { source: 'operator', label: 'Your prompt', text: prompt };
  if (kind === 'agent') return [operator];
  return [
    operator,
    { source: 'engine', label: 'Read-only critic guard', text: `## Critic instructions\n${criticRole(prompts)}\n\n${renderPrompt('criticSecurity', prompts)}` },
    { source: 'engine', label: 'Verdict contract', text: `${CRITIC_VERDICT_CONTRACT}\n\n${FINDINGS_NOTE}` },
  ];
}

export interface RepoRevision extends TaskRepo {
  candidateOid: string | null;
  dirty: boolean;
}

function repoRevisionsSection(changed: readonly RepoRevision[]): string {
  const intro = '## Repositories\nThis Task works across several separate git repositories.';
  if (changed.length === 0) return `${intro} None of them has changed since the Task started.`;
  const lines = changed.map((repo) => {
    const label = repo.path === HOME_REPO_PATH ? `\`${repo.path}\` (the Home Repo)` : `\`${repo.path}\``;
    const base = repo.baseOid ?? 'none (it had no commits when the Task started)';
    return `- ${label}: base branch ${repo.baseBranch ?? 'none (detached HEAD)'}, base revision ${base}, candidate revision ${repo.candidateOid ?? 'none (no commits yet)'}${repo.dirty ? ', plus uncommitted changes' : ''}`;
  });
  return `${intro} These have changed since it started; paths are relative to the working directory. Compare the two revisions inside each one, for example \`git -C <path> diff <base> <candidate>\`.\n${lines.join('\n')}`;
}

export function buildWorkflowCriticPrompt(prompt: string, prompts: EnginePrompts, changedRepos?: readonly RepoRevision[]): string {
  const [operator, ...engine] = assembleStepPrompt('critic', prompt, prompts).map((segment) => segment.text);
  return [operator, ...(changedRepos ? [repoRevisionsSection(changedRepos)] : []), ...engine]
    .join('\n\n');
}

export function buildClassifierPrompt(input: ClassifierInput, prompts: EnginePrompts): string {
  const { options, ...ticket } = input;
  return renderPrompt('routeClassifier', prompts, {
    options: options.map((o) => `- ${o.id}: ${o.description} (${o.harness} ${o.model})`).join('\n'),
    ticket: JSON.stringify(ticket, null, 2),
  });
}

/** Single pass, so Ticket text can never inject a placeholder. */
export function renderAgentPrompt(text: string, fields: Record<string, string | number>, context?: ExpressionContext): string {
  const spans = context ? findInterpolations(text) : [];
  let out = '';
  let last = 0;
  for (const span of spans) {
    out += fillTemplate(text.slice(last, span.start), fields) + interpolate(text.slice(span.start, span.end), context!);
    last = span.end;
  }
  return out + fillTemplate(text.slice(last), fields);
}
