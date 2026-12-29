import { describe, expect, it } from 'vitest';
import { changeSetOf, changeTotals, changedFilesFromNumstat, currentAttemptId, attemptDisplay, diffSections, fileSelected, unchangedLabel } from '../web/src/attempt-rail-model.js';
import type { AttemptSummary, StepRun } from '../web/src/types.js';

function run(over: Partial<AttemptSummary> = {}): AttemptSummary {
  return {
    pullRequestUrl: null, pullRequests: [],
    id: 1,
    taskId: 7,
    number: 1,
    state: 'running',
    reason: null,
    stopReason: null,
    sessionId: null,
    prompt: null,
    branch: null,
    baseBranch: null,
    usage: null,
    cost: null,
    startedAt: 1_000_000,
    finishedAt: null,
    ...over,
  };
}

function step(over: Partial<StepRun> = {}): StepRun {
  return {
    id: 1, attemptId: 1, stepId: 'implement', action: 'agent', kind: 'agent', pass: 1, position: 1, state: 'running', outcome: null, summary: null, detail: null, condition: null,
    outputs: { stdout: '', exitCode: null }, hasPrompt: false, sessionRowId: null, harness: null, model: null, cost: null, startedAt: 1_000, endedAt: null, ...over,
  };
}

describe('attemptDisplay', () => {
  it('reads a settled terminal state before whatever Step was running when it ended', () => {
    expect(attemptDisplay(run({ state: 'completed' }), [step({ stepId: 'review', state: 'pass', outcome: 'pass' })])).toEqual({
      word: 'done',
      dot: 'merged',
      pulse: false,
    });
    expect(attemptDisplay(run({ state: 'failed' }), [step({ stepId: 'verify', state: 'fail', outcome: 'fail' })])).toEqual({
      word: 'failed',
      dot: 'fail',
      pulse: false,
    });
  });

  it('colours a failed run fail and a cancelled run neutral, neither pulsing', () => {
    expect(attemptDisplay(run({ state: 'failed' }))).toEqual({
      word: 'failed',
      dot: 'fail',
      pulse: false,
    });
    expect(attemptDisplay(run({ state: 'cancelled' }))).toEqual({
      word: 'cancelled',
      dot: 'neutral',
      pulse: false,
    });
  });

  it('never reads a running run as anything but live work — there is no parked human gate', () => {
    for (const stepId of ['rebase', 'implement', 'verify', 'review']) {
      const steps = [step({ stepId, state: 'running' })];
      expect(attemptDisplay(run({ state: 'running' }), steps).pulse).toBe(true);
      expect(attemptDisplay(run({ state: 'running' }), steps).dot).toBe('running');
    }
  });

  it('carries the running step id as the word on a pulsing amber dot for in-flight work', () => {
    expect(attemptDisplay(run({ state: 'running' }), [step({ stepId: 'verify', state: 'running' })])).toEqual({
      word: 'verify',
      dot: 'running',
      pulse: true,
    });
    expect(attemptDisplay(run({ state: 'running' }), [step({ stepId: 'review', state: 'running' })])).toEqual({
      word: 'review',
      dot: 'running',
      pulse: true,
    });
  });

  it('falls back to a generic "running" when no Step is currently running (e.g. mid-merge, or before the first Step starts)', () => {
    expect(attemptDisplay(run({ state: 'running' }), [])).toEqual({
      word: 'running',
      dot: 'running',
      pulse: true,
    });
    expect(attemptDisplay(run({ state: 'running' }), [step({ state: 'pass', outcome: 'pass' })]).word).toBe('running');
  });

  it('reads a completed run by its publish step run', () => {
    const publish = (action: string, outcome: StepRun['outcome'] = 'pass') => step({ stepId: 'ship', action, kind: 'publish', state: outcome ?? 'running', outcome });
    const word = (steps: StepRun[]) => attemptDisplay(run({ state: 'completed' }), steps).word;
    expect(word([publish('merge')])).toBe('merged');
    expect(word([publish('open-pr')])).toBe('PR opened');
    expect(word([publish('artifact')])).toBe('artifact kept');
    expect(word([step({ state: 'pass', outcome: 'pass' })])).toBe('done');
    expect(word([publish('merge', 'fail')])).toBe('done');
  });
});

describe('currentAttemptId', () => {
  it('is the highest attempt, whatever the array order', () => {
    expect(
      currentAttemptId([run({ id: 3, number: 2 }), run({ id: 9, number: 3 }), run({ id: 1, number: 1 })]),
    ).toBe(9);
  });

  it('is null for a task with no runs', () => {
    expect(currentAttemptId([])).toBeNull();
  });
});

describe('changedFilesFromNumstat', () => {
  it('turns git diff --numstat entries into selectable changed-file rows with exact counts', () => {
    expect(
      changedFilesFromNumstat('96\t0\tsrc/server/rate-limit.ts\n5\t3\tsrc/server/app.ts'),
    ).toEqual([
      { path: 'src/server/rate-limit.ts', kind: 'M', additions: 96, deletions: 0 },
      { path: 'src/server/app.ts', kind: 'M', additions: 5, deletions: 3 },
    ]);
  });

  it('reads a binary file (- / -) as zero changed lines', () => {
    expect(changedFilesFromNumstat('-\t-\tassets/logo.png')).toEqual([
      { path: 'assets/logo.png', kind: 'M', additions: 0, deletions: 0 },
    ]);
  });

  it('treats an unavailable numstat as no files', () => {
    expect(changedFilesFromNumstat(null)).toEqual([]);
    expect(changedFilesFromNumstat('')).toEqual([]);
  });
});

describe('changedFilesFromNumstat real git output', () => {
  it('names renames by their new path and decodes quoted paths', () => {
    const numstat = [
      '-\t-\tbin.dat',
      '1\t0\tdir with space/x y.ts',
      '0\t0\tsrc/a/g.ts => g.ts',
      '0\t0\tsrc/{a => b}/f.ts',
      '0\t0\tsrc/{old.ts => new.ts}',
      '0\t0\tsrc/{ => sub}/h.ts',
      '1\t0\t"tab\\tname.ts"',
      '1\t0\t"\\303\\251.ts"',
      '',
    ].join('\n');
    expect(changedFilesFromNumstat(numstat).map((f) => f.path)).toEqual([
      'bin.dat',
      'dir with space/x y.ts',
      'g.ts',
      'src/b/f.ts',
      'src/new.ts',
      'src/sub/h.ts',
      'tab\tname.ts',
      'é.ts',
    ]);
  });
});

describe('changeSetOf (ADR-0060 grouped changes)', () => {
  const home = { path: '.', baseBranch: 'main', stat: '3\t1\tsrc/a.ts\n2\t0\tREADME.md' };
  const api = { path: 'services/api', baseBranch: 'develop', stat: '5\t5\tsrc/a.ts' };

  it('is a single ungrouped list when the Task has no Child Repos', () => {
    const set = changeSetOf(null, '1\t2\tsrc/x.ts');
    expect(set).toEqual({ kind: 'single', files: [{ path: 'src/x.ts', kind: 'M', additions: 1, deletions: 2 }] });
  });

  it('groups changed repos in server order, naming the Home Repo and Child Repos', () => {
    const set = changeSetOf([home, api], null);
    expect(set.kind).toBe('grouped');
    if (set.kind !== 'grouped') return;
    expect(set.groups.map((g) => [g.repo, g.name, g.baseBranch, g.files.length, g.unreadable])).toEqual([
      ['.', 'Home Repo', 'main', 2, false],
      ['services/api', 'services/api', 'develop', 1, false],
    ]);
    expect(set.unchanged).toBe(0);
  });

  it('counts empty-stat repos as unchanged and drops them from the groups', () => {
    const set = changeSetOf([home, { path: 'a', baseBranch: null, stat: '' }, { path: 'b', baseBranch: null, stat: '' }], null);
    if (set.kind !== 'grouped') throw new Error('expected grouped');
    expect(set.groups.map((g) => g.repo)).toEqual(['.']);
    expect(set.unchanged).toBe(2);
  });

  it('keeps an unreadable repo as a group and never counts it as unchanged', () => {
    const set = changeSetOf([{ path: 'svc', baseBranch: 'main', stat: null }], null);
    if (set.kind !== 'grouped') throw new Error('expected grouped');
    expect(set.groups).toEqual([{ repo: 'svc', name: 'svc', baseBranch: 'main', files: [], unreadable: true }]);
    expect(set.unchanged).toBe(0);
  });

  it('totals every repo, including same-path files', () => {
    expect(changeTotals(changeSetOf([home, api], null))).toEqual({ files: 3, additions: 10, deletions: 6 });
    expect(changeTotals(changeSetOf(null, '1\t2\tx'))).toEqual({ files: 1, additions: 1, deletions: 2 });
  });

  it('words the unchanged count in the singular and plural', () => {
    expect(unchangedLabel(1)).toBe('1 repo unchanged');
    expect(unchangedLabel(5)).toBe('5 repos unchanged');
  });

  it('matches a selection on repo and path, defaulting to the Home Repo', () => {
    expect(fileSelected({ path: 'src/a.ts', repo: 'services/api' }, 'services/api', 'src/a.ts')).toBe(true);
    expect(fileSelected({ path: 'src/a.ts', repo: 'services/api' }, '.', 'src/a.ts')).toBe(false);
    expect(fileSelected({ path: 'src/a.ts' }, '.', 'src/a.ts')).toBe(true);
    expect(fileSelected(null, '.', 'src/a.ts')).toBe(false);
  });

  it('sections diff files by repo in model order, hiding repos without files', () => {
    const set = changeSetOf([home, api, { path: 'z', baseBranch: null, stat: '' }], null);
    const files = [
      { repo: 'services/api', path: 'src/a.ts' },
      { repo: '.', path: 'src/a.ts' },
    ];
    const sections = diffSections(set, files);
    expect(sections.map((s) => [s.repo, s.files.map((f) => f.path)])).toEqual([
      ['.', ['src/a.ts']],
      ['services/api', ['src/a.ts']],
    ]);
  });
});
