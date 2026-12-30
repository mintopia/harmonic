import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baselineConfig } from '../src/config.js';
import type { AttemptRow, TaskRepo, TaskRow } from '../src/db/schema.js';
import { bundledEnginePrompts } from '../src/domain/bundled-prompts.js';
import { resolveRoute } from '../src/domain/route.js';
import type { TaskWithDeps } from '../src/domain/tasks.js';
import { MergeCoordinator, type MergeCoordinatorDeps } from '../src/execution/merge-coordinator.js';
import { hasCandidateFor } from '../src/server/serialize.js';

const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const commitFile = (dir: string, file: string, content: string): string => {
  writeFileSync(join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `write ${file}`);
  return git(dir, 'rev-parse', 'HEAD');
};

const API = 'services/api';
const WEB = 'services/web';
const BRANCH = 'harmonic/task-1';

// Real git refuses the update at once, where a held ref lock would cost core.filesRefLockTimeout per attempt.
const refuseTrunkUpdates = (repo: string): (() => void) => {
  const hook = join(repo, '.git/hooks/reference-transaction');
  writeFileSync(hook, '#!/bin/sh\n[ "$1" = prepared ] && grep -q " refs/heads/trunk$" && exit 1\nexit 0\n', { mode: 0o755 });
  return () => rmSync(hook);
};

interface RecordedStep {
  repo: string;
  step: string;
}

describe('mergeTicket across the repos a Task spans (#1053)', () => {
  let home: string;
  let api: string;
  let web: string;
  let steps: RecordedStep[];
  let syncErrors: string[];
  let turns: string[];
  let resolveTurn: (cwd: string) => void;
  let recordedMerges: Map<string, string>;

  const initRepo = (dir: string, base: string): void => {
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', base);
    commitFile(dir, 'shared.txt', `${base}\n`);
  };
  const commitOnBranch = (repo: string, file: string, content: string, branch = BRANCH): string => {
    const base = git(repo, 'symbolic-ref', '--short', 'HEAD');
    if (git(repo, 'branch', '--list', branch) === '') git(repo, 'branch', branch, base);
    git(repo, 'switch', '-q', branch);
    const oid = commitFile(repo, file, content);
    git(repo, 'switch', '-q', base);
    return oid;
  };
  const taskRepos = (): TaskRepo[] => [
    { path: '.', baseBranch: 'main', baseOid: null },
    { path: API, baseBranch: 'trunk', baseOid: null },
    { path: WEB, baseBranch: 'stable', baseOid: null },
  ];
  const coordinator = (): MergeCoordinator =>
    new MergeCoordinator({
      getConfig: baselineConfig,
      prompts: bundledEnginePrompts,
      attempts: {
        latestMergeOidByRepoPath: async () => recordedMerges,
        appendEvent: async (_id: number, { payload }: { payload: { event: string; repo: string; step: { step: string; mergeOid: string; error?: string } } }) => {
          if (payload.event === 'merge-step') steps.push({ repo: payload.repo, step: payload.step.step });
          if (payload.event === 'merge-step' && payload.step.step === 'checkout-synced' && payload.step.error) syncErrors.push(payload.step.error);
          if (payload.event === 'merge-step' && payload.step.step === 'merged') recordedMerges.set(payload.repo, payload.step.mergeOid);
          return {};
        },
        addAgentDuration: async () => undefined,
      },
      criticDrive: {
        run: async ({ cwd }: { cwd: string }) => {
          turns.push(cwd);
          resolveTurn(cwd);
          return { output: 'ok', permissionRequests: [] };
        },
      },
      routing: { ticketRoute: async () => resolveRoute(baselineConfig(), 'claude', 'm', null) },
    } as unknown as MergeCoordinatorDeps);
  const merge = ({ repos = taskRepos(), branch = BRANCH, conflictResolveTurns = 0 }: { repos?: TaskRepo[]; branch?: string; conflictResolveTurns?: number } = {}) =>
    coordinator().mergeTicket({ id: 1, workingDir: home, workspaceId: 1, conflictResolveTurns, repos } as TaskRow, { id: 1, number: 1, baseBranch: 'main', branch } as AttemptRow);
  const tips = (): string[] => [home, api, web].map((dir) => git(dir, 'rev-parse', 'HEAD'));
  const stepsOf = (repo: string): string[] => steps.filter((step) => step.repo === repo).map(({ step }) => step);
  const detailOf = async (outcome: ReturnType<typeof merge>): Promise<string> => {
    const settled = await outcome;
    if (settled.ok) throw new Error('expected the merge to fail');
    return settled.detail;
  };

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'harmonic-multi-merge-')));
    api = join(home, API);
    web = join(home, WEB);
    initRepo(home, 'main');
    commitFile(home, '.gitignore', '/services/api/\n/services/web/\n');
    initRepo(api, 'trunk');
    initRepo(web, 'stable');
    for (const dir of [home, api, web]) git(dir, 'branch', BRANCH);
    steps = [];
    recordedMerges = new Map();
    syncErrors = [];
    turns = [];
    resolveTurn = () => undefined;
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('merges every changed repo into its own base, skips the unchanged one, and keeps local edits', async () => {
    const [homeBase, apiBase, webBase] = tips();
    const homeTip = commitOnBranch(home, 'home.txt', 'home\n');
    const apiTip = commitOnBranch(api, 'api.txt', 'api\n');
    writeFileSync(join(home, 'notes.txt'), 'mine\n');
    writeFileSync(join(api, 'shared.txt'), 'my edit\n');

    expect(await merge()).toMatchObject({ ok: true, repos: [{ path: '.', baseBranch: 'main' }, { path: API, baseBranch: 'trunk' }] });

    expect(git(home, 'log', '-1', '--format=%P', 'main')).toBe(`${homeBase} ${homeTip}`);
    expect(git(api, 'log', '-1', '--format=%P', 'trunk')).toBe(`${apiBase} ${apiTip}`);
    expect(git(web, 'rev-parse', 'stable')).toBe(webBase);
    expect([home, api, web].map((dir) => git(dir, 'symbolic-ref', '--short', 'HEAD'))).toEqual(['main', 'trunk', 'stable']);
    expect(git(home, 'status', '--porcelain')).toBe('?? notes.txt');
    expect(git(api, 'status', '--porcelain')).toBe('M shared.txt');
    expect(readFileSync(join(api, 'shared.txt'), 'utf8')).toBe('my edit\n');
    expect(readFileSync(join(api, 'api.txt'), 'utf8')).toBe('api\n');
    expect(stepsOf('.')).toEqual(['started', 'post-check-skipped', 'checkout-synced', 'merged']);
    expect(stepsOf(API)).toEqual(['started', 'post-check-skipped', 'checkout-synced', 'merged']);
    expect(stepsOf(WEB)).toEqual([]);
  });

  it('publishes nothing when one repo conflicts, and names it with its files', async () => {
    commitOnBranch(home, 'home.txt', 'home\n');
    commitOnBranch(api, 'shared.txt', 'task\n');
    commitFile(api, 'shared.txt', 'operator\n');
    const before = tips();

    const outcome = await merge({ conflictResolveTurns: 2 });

    expect(outcome).toMatchObject({ ok: false, reason: 'conflict', conflictedFiles: [`${API}/shared.txt`] });
    expect(outcome.ok ? '' : outcome.detail).toMatch(/^Child Repo services\/api stopped the merge\. Nothing was published\.\n.*2 automated resolve turns could not settle/);
    expect(turns).toHaveLength(2);
    expect(tips()).toEqual(before);
    expect(stepsOf(API)).toEqual(['started', 'conflict', 'resolve-turn', 'resolve-turn', 'escalated']);
  });

  it('merges once a resolve turn settles the conflict in a Child Repo', async () => {
    commitOnBranch(home, 'home.txt', 'home\n');
    commitOnBranch(api, 'shared.txt', 'task\n');
    commitFile(api, 'shared.txt', 'operator\n');
    resolveTurn = (cwd) => {
      writeFileSync(join(cwd, 'shared.txt'), 'both\n');
      git(cwd, 'add', 'shared.txt');
    };

    expect(await merge({ conflictResolveTurns: 1 })).toMatchObject({ ok: true, resolved: { turns: 1, files: [`${API}/shared.txt`] } });

    expect(git(api, 'show', 'trunk:shared.txt')).toBe('both');
    expect(git(home, 'show', 'main:home.txt')).toBe('home');
  });

  it('publishes nothing when a base moves into conflict after its merge was built', async () => {
    commitOnBranch(home, 'home.txt', 'home\n');
    commitOnBranch(api, 'api.txt', 'task\n');
    commitOnBranch(web, 'shared.txt', 'task\n');
    commitFile(web, 'shared.txt', 'operator\n');
    const [homeBase, , webBase] = tips();
    let apiBase = '';
    resolveTurn = (cwd) => {
      if (apiBase !== '') return;
      apiBase = commitFile(api, 'api.txt', 'operator\n');
      writeFileSync(join(cwd, 'shared.txt'), 'both\n');
      git(cwd, 'add', 'shared.txt');
    };

    expect(await detailOf(merge({ conflictResolveTurns: 1 }))).toMatch(/^Child Repo services\/api stopped the merge\. Nothing was published\./);

    expect(tips()).toEqual([homeBase, apiBase, webBase]);
    expect(stepsOf(API)).toContain('rebuilding');
  });

  it('reconciles a repo whose base moved after its merge was built', async () => {
    commitOnBranch(api, 'api.txt', 'task\n');
    commitOnBranch(web, 'shared.txt', 'task\n');
    commitFile(web, 'shared.txt', 'operator\n');
    let moved = '';
    resolveTurn = (cwd) => {
      moved = commitFile(api, 'other.txt', 'operator\n');
      writeFileSync(join(cwd, 'shared.txt'), 'both\n');
      git(cwd, 'add', 'shared.txt');
    };

    expect(await merge({ conflictResolveTurns: 1 })).toMatchObject({ ok: true });

    expect(git(api, 'rev-parse', 'trunk^1')).toBe(moved);
    expect(git(api, 'show', 'trunk:api.txt')).toBe('task');
    expect(stepsOf(API)).toContain('reconciled');
  });

  it('lists what merged and what did not when publishing stops partway, and a rerun finishes only the rest', async () => {
    commitOnBranch(home, 'home.txt', 'home\n');
    commitOnBranch(api, 'api.txt', 'api\n');
    commitOnBranch(web, 'web.txt', 'web\n');
    const [, apiBase, webBase] = tips();
    const allowTrunkUpdates = refuseTrunkUpdates(api);

    const detail = await detailOf(merge());

    expect(detail).toContain('Child Repo services/api stopped the merge. Merged: Home Repo (into main). Not merged: Child Repo services/api (into trunk), Child Repo services/web (into stable).');
    const homeMerge = git(home, 'rev-parse', 'main');
    expect(git(home, 'show', 'main:home.txt')).toBe('home');
    expect(tips()).toEqual([homeMerge, apiBase, webBase]);

    expect(await detailOf(merge())).toContain('Merged: Home Repo (into main). Not merged:');

    allowTrunkUpdates();
    steps = [];
    expect(await merge()).toMatchObject({ ok: true, repos: [{ path: '.' }, { path: API }, { path: WEB }] });
    expect(git(home, 'rev-parse', 'main')).toBe(homeMerge);
    expect(git(api, 'show', 'trunk:api.txt')).toBe('api');
    expect(git(web, 'show', 'stable:web.txt')).toBe('web');
    expect(stepsOf('.')).toEqual([]);
  });

  it('does not deadlock when two Tasks list the same repos in opposite orders', async () => {
    const other = 'harmonic/task-2';
    for (const dir of [home, api, web]) git(dir, 'branch', other);
    for (const [index, dir] of [home, api, web].entries()) {
      commitOnBranch(dir, `one-${index}.txt`, 'one\n');
      commitOnBranch(dir, `two-${index}.txt`, 'two\n', other);
    }

    const outcomes = await Promise.all([merge(), merge({ repos: taskRepos().toReversed(), branch: other })]);

    expect(outcomes).toMatchObject([{ ok: true }, { ok: true }]);
    for (const [index, dir] of [home, api, web].entries()) expect(git(dir, 'ls-tree', '--name-only', 'HEAD').split('\n')).toEqual(expect.arrayContaining([`one-${index}.txt`, `two-${index}.txt`]));
  });

  it('still lists a merged repo after a rebase moved its branch onto the merge', async () => {
    commitOnBranch(home, 'home.txt', 'home\n');
    commitOnBranch(api, 'api.txt', 'api\n');
    const allowTrunkUpdates = refuseTrunkUpdates(api);
    await merge();
    git(home, 'branch', '-f', BRANCH, 'main');

    expect(await detailOf(merge())).toContain('Merged: Home Repo (into main). Not merged: Child Repo services/api (into trunk).');

    allowTrunkUpdates();
    expect(await merge()).toMatchObject({ ok: true, repos: [{ path: '.' }, { path: API }] });
  });

  it('finishes the checkout sync of a repo whose publish was cut off after its ref moved', async () => {
    commitOnBranch(home, 'home.txt', 'home\n');
    commitOnBranch(home, 'shared.txt', 'task\n');
    commitOnBranch(api, 'api.txt', 'api\n');
    const oldTip = git(home, 'rev-parse', 'main');
    const mergeOid = git(home, 'commit-tree', '-p', oldTip, '-p', BRANCH, '-m', 'merge', `${BRANCH}^{tree}`);
    writeFileSync(join(home, '.gitignore'), '/services/api/\n/services/web/\n/mine/\n');
    git(home, 'update-ref', 'refs/heads/main', mergeOid);

    expect(await merge()).toMatchObject({ ok: true });

    expect(git(home, 'rev-parse', 'main')).toBe(mergeOid);
    expect(git(home, 'status', '--porcelain')).toBe('M .gitignore');
    expect(readFileSync(join(home, 'home.txt'), 'utf8')).toBe('home\n');
    expect(readFileSync(join(home, 'shared.txt'), 'utf8')).toBe('task\n');
    expect(stepsOf('.')).toEqual(['checkout-synced']);
  });

  it('leaves a merge the operator has staged a revert of alone on a rerun', async () => {
    commitOnBranch(home, 'home.txt', 'home\n');
    commitOnBranch(api, 'api.txt', 'api\n');
    const allowTrunkUpdates = refuseTrunkUpdates(api);
    await merge();
    allowTrunkUpdates();
    git(home, 'revert', '-n', '-m', '1', 'HEAD');

    expect(await merge()).toMatchObject({ ok: true });

    expect(git(home, 'status', '--porcelain')).toBe('D  home.txt');
  });

  it('merges the other repos when a cut-off checkout sync cannot be finished, and reports it', async () => {
    commitOnBranch(home, 'shared.txt', 'task\n');
    commitOnBranch(api, 'api.txt', 'api\n');
    git(home, 'update-ref', 'refs/heads/main', git(home, 'commit-tree', '-p', 'main', '-p', BRANCH, '-m', 'merge', `${BRANCH}^{tree}`));
    writeFileSync(join(home, 'shared.txt'), 'operator\n');
    writeFileSync(join(home, '.git/index.lock'), '');

    expect(await merge()).toMatchObject({ ok: true });

    expect(git(api, 'show', 'trunk:api.txt')).toBe('api');
    expect(readFileSync(join(home, 'shared.txt'), 'utf8')).toBe('operator\n');
    expect(stepsOf('.')).toEqual(['checkout-synced']);
  });

  it('reports a merged repo whose index cannot be read instead of assuming its checkout is current', async () => {
    commitOnBranch(home, 'home.txt', 'home\n');
    commitOnBranch(api, 'api.txt', 'api\n');
    git(home, 'update-ref', 'refs/heads/main', git(home, 'commit-tree', '-p', 'main', '-p', BRANCH, '-m', 'merge', `${BRANCH}^{tree}`));
    writeFileSync(join(home, '.git/index'), 'not an index');

    expect(await merge()).toMatchObject({ ok: true });

    expect(git(api, 'show', 'trunk:api.txt')).toBe('api');
    expect(stepsOf('.')).toEqual(['checkout-synced']);
    expect(syncErrors).toEqual([expect.stringContaining('index file')]);
  });

  it('names a Child Repo that is missing at merge time, and publishes nothing', async () => {
    commitOnBranch(home, 'home.txt', 'home\n');
    const homeBase = git(home, 'rev-parse', 'main');
    rmSync(web, { recursive: true });

    expect(await detailOf(merge())).toMatch(/^Child Repo services\/web stopped the merge\. Nothing was published\.\n.*no longer a git repository/);

    expect(git(home, 'rev-parse', 'main')).toBe(homeBase);
  });

  it('lists what already merged when a Child Repo goes missing before the rerun', async () => {
    commitOnBranch(home, 'home.txt', 'home\n');
    commitOnBranch(api, 'api.txt', 'api\n');
    refuseTrunkUpdates(api);
    await merge();
    rmSync(web, { recursive: true });

    expect(await detailOf(merge())).toContain('Child Repo services/web stopped the merge. Merged: Home Repo (into main). Not merged: Child Repo services/api (into trunk).');
  });

  it('passes without moving anything when no repo has changes', async () => {
    const before = tips();
    expect(await merge()).toMatchObject({ ok: true, repos: [] });
    expect(tips()).toEqual(before);
  });
});

describe('Accept across the repos a Task spans (#1053)', () => {
  it('has a candidate when only a Child Repo has commits, in the API and in the action', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'harmonic-multi-candidate-')));
    try {
      const api = join(home, API);
      for (const [dir, base] of [[home, 'main'], [api, 'trunk']] as const) {
        mkdirSync(dir, { recursive: true });
        git(dir, 'init', '-q', '-b', base);
        commitFile(dir, 'shared.txt', 'base\n');
        git(dir, 'branch', BRANCH);
      }
      git(api, 'switch', '-q', BRANCH);
      const tip = commitFile(api, 'api.txt', 'api\n');
      const repos: TaskRepo[] = [{ path: '.', baseBranch: 'main', baseOid: null }, { path: API, baseBranch: 'trunk', baseOid: null }];

      const attempt = { branch: BRANCH, baseBranch: 'main' } as AttemptRow;

      const head = await new MergeCoordinator({} as MergeCoordinatorDeps).candidateHead({ workingDir: home, isolationMode: 'worktree', repos } as TaskRow, attempt);

      expect(head).toBe(tip);
      expect(await hasCandidateFor({ workingDir: home, isolationMode: 'worktree', state: 'escalated', repos } as TaskWithDeps, attempt)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
