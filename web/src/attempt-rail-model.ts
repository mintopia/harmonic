// Explicit .js extension: this module is shared with the node-side test
// project, whose nodenext resolution requires it (Vite maps .js → .ts).
import type { AttemptSummary, RepoDiff, StepRun } from './types.js';

/** The state-signal family a run's dot/word draws from (DESIGN.md § Signal
 * Rule); `neutral` is the un-coloured register (cancelled). */
export type AttemptDot = 'running' | 'fail' | 'merged' | 'neutral';

/** How a single run reads at a glance: its disposition word, the signal dot
 * that word rides, and whether the dot pulses (only live, unparked work). */
export interface AttemptDisplay {
  word: string;
  dot: AttemptDot;
  pulse: boolean;
}

/**
 * A run's disposition, folded from its terminal state first and only then its
 * live Step: a still-`running` run reads by whichever Step is currently
 * running in its owning Attempt.
 * `steps` is the matching Attempt's timeline (by `run.attempt` ===
 * `Attempt.number`); pass `[]` when it isn't loaded (e.g. a historical run
 * the gate bar never actually renders `running` for). Pure.
 */
type RailStep = Pick<StepRun, 'stepId' | 'state'> & Partial<Pick<StepRun, 'action' | 'outcome'>>;

const PUBLISH_WORD: Record<string, string> = { merge: 'merged', 'open-pr': 'PR opened', artifact: 'artifact kept' };

/** What a completed Attempt published: its publish step run's result, else `done`. */
export function publishWord(steps: readonly RailStep[]): string {
  const publish = steps.findLast((step) => step.action !== undefined && step.action in PUBLISH_WORD && step.outcome === 'pass');
  return (publish?.action && PUBLISH_WORD[publish.action]) || 'done';
}

export function attemptDisplay(run: Pick<AttemptSummary, 'state'>, steps: readonly RailStep[] = []): AttemptDisplay {
  switch (run.state) {
    case 'failed':
      return { word: 'failed', dot: 'fail', pulse: false };
    case 'cancelled':
      return { word: 'cancelled', dot: 'neutral', pulse: false };
    case 'completed':
      return { word: publishWord(steps), dot: 'merged', pulse: false };
    case 'running': {
      const word = steps.find((step) => step.state === 'running')?.stepId ?? 'running';
      return { word, dot: 'running', pulse: true };
    }
  }
}

/** A changed file the rail can link into the worktree-wide Changes view.
 *
 * `git diff --numstat` does not include Git's add/modify status, so the current
 * endpoint can only truthfully render the neutral `M` badge. Keeping that
 * limitation in this view model makes the eventual richer diff response a
 * single-boundary upgrade rather than an inference in the component.
 */
export interface ChangedFile {
  path: string;
  kind: 'M';
  additions: number;
  deletions: number;
}

/** Post-image path of a numstat path field: `a/{x => y}/f` and `old => new` rename forms, git-quoted names. */
export function numstatPath(raw: string): string {
  const unquote = (p: string) =>
    p.startsWith('"') && p.endsWith('"')
      ? new TextDecoder().decode(
          Uint8Array.from(
            p.slice(1, -1).replace(/\\(?:([0-7]{3})|(.))/g, (_, o: string | undefined, c: string) =>
              o ? String.fromCharCode(parseInt(o, 8)) : ({ t: '\t', n: '\n' } as Record<string, string>)[c] ?? c,
            ),
            (ch) => ch.charCodeAt(0),
          ),
        )
      : p;
  const path = unquote(raw);
  const brace = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(path);
  if (brace) return `${brace[1]}${brace[3]}${brace[4]}`.replace(/\/\//g, '/');
  const arrow = path.indexOf(' => ');
  return arrow >= 0 ? path.slice(arrow + 4) : path;
}

/**
 * Parse the per-file lines from `git diff --numstat`, each
 * `additions<TAB>deletions<TAB>path`. Counts are exact line totals — unlike the
 * `--stat` graph, whose `+`/`-` bar is a width-capped histogram that collapses
 * to a `+1`/`-1` fiction on small diffs. A binary file reports `-` for both
 * counts, which reads as 0 changed lines.
 */
export function changedFilesFromNumstat(numstat: string | null): ChangedFile[] {
  if (!numstat) return [];
  const files: ChangedFile[] = [];
  for (const line of numstat.split('\n')) {
    const match = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(line);
    if (!match) continue;
    const additions = match[1];
    const deletions = match[2];
    const path = match[3];
    if (additions === undefined || deletions === undefined || path === undefined) continue;
    files.push({
      path: numstatPath(path),
      kind: 'M',
      additions: additions === '-' ? 0 : Number(additions),
      deletions: deletions === '-' ? 0 : Number(deletions),
    });
  }
  return files;
}

/** The current run's id: the highest attempt. `null` for a task with no runs.
 * Attempts need not arrive sorted — picked by max `attempt`, not array position. */
export function currentAttemptId(runs: AttemptSummary[]): number | null {
  let current: AttemptSummary | null = null;
  for (const run of runs) {
    if (!current || run.number > current.number) current = run;
  }
  return current?.id ?? null;
}

/** The Home Repo's path in a RepoDiff and on a RepoDiffFile. */
export const HOME_REPO_PATH = '.';

export interface RepoChangeGroup<F = ChangedFile> {
  repo: string;
  name: string;
  baseBranch: string | null;
  files: F[];
  unreadable: boolean;
}

/** A Task's changed files: one flat list, or grouped by git repo (ADR-0060). */
export type ChangeSet<F = ChangedFile> =
  | { kind: 'single'; files: F[] }
  | { kind: 'grouped'; groups: RepoChangeGroup<F>[]; unchanged: number };

export function repoName(repo: string): string {
  return repo === HOME_REPO_PATH ? 'Home Repo' : repo;
}

export function changeSetOf(repoDiffs: RepoDiff[] | null, stat: string | null): ChangeSet {
  if (repoDiffs === null) return { kind: 'single', files: changedFilesFromNumstat(stat) };
  const groups: RepoChangeGroup[] = [];
  let unchanged = 0;
  for (const diff of repoDiffs) {
    const files = changedFilesFromNumstat(diff.stat);
    const unreadable = diff.stat === null;
    if (files.length === 0 && !unreadable) unchanged += 1;
    else groups.push({ repo: diff.path, name: repoName(diff.path), baseBranch: diff.baseBranch, files, unreadable });
  }
  return { kind: 'grouped', groups, unchanged };
}

export function changeSetFiles<F>(set: ChangeSet<F>): F[] {
  return set.kind === 'single' ? set.files : set.groups.flatMap((group) => group.files);
}

export function changeTotals(set: ChangeSet): { files: number; additions: number; deletions: number } {
  const files = changeSetFiles(set);
  return {
    files: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
  };
}

export function unchangedLabel(count: number): string {
  return `${count} ${count === 1 ? 'repo' : 'repos'} unchanged`;
}

/** Whether a rail selection (repo omitted = Home Repo) points at this repo's file. */
export function fileSelected(selection: { path: string; repo?: string } | null | undefined, repo: string, path: string): boolean {
  return selection != null && selection.path === path && (selection.repo ?? HOME_REPO_PATH) === repo;
}

/** Diff files sectioned by the set's repo order; a repo with no files is hidden unless unreadable. */
export function diffSections<F extends { repo: string }>(set: ChangeSet, files: F[]): RepoChangeGroup<F>[] {
  if (set.kind === 'single') return [];
  return set.groups
    .map((group) => ({ ...group, files: files.filter((file) => file.repo === group.repo) }))
    .filter((group) => group.files.length > 0 || group.unreadable);
}
