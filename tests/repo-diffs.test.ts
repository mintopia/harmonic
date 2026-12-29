import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attemptRepoDiffFiles, attemptRepoStats, snapshotRepoDiffs } from '../src/execution/repo-diffs.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' }).trim();

const branch = 'harmonic/task-7';

describe('repo diffs of a worktree-mode Task', () => {
  let root: string;
  let home: string;
  let api: string;
  let worktree: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'harmonic-repo-diffs-'));
    home = join(root, 'home');
    api = join(home, 'services/api');
    worktree = join(root, 'worktree');
    for (const [dir, base] of [[home, 'main'], [api, 'trunk']] as const) {
      mkdirSync(dir, { recursive: true });
      git(dir, 'init', '-q', '-b', base);
      writeFileSync(join(dir, 'notes.txt'), 'base\n');
      git(dir, 'add', 'notes.txt');
      git(dir, 'commit', '-q', '-m', 'base');
    }
    git(home, 'worktree', 'add', '-q', '-b', branch, worktree);
    git(api, 'worktree', 'add', '-q', '-b', branch, join(worktree, 'services/api'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const task = () => ({
    id: 7,
    workingDir: home,
    isolationMode: 'worktree',
    repos: [
      { path: '.', baseBranch: 'main', baseOid: git(home, 'rev-parse', 'main') },
      { path: 'services/api', baseBranch: 'trunk', baseOid: git(api, 'rev-parse', 'trunk') },
    ],
  });
  const running = { id: 1, state: 'running' as const, branch, repoDiffs: null };

  it('reads uncommitted work from each repo\'s worktree while the Attempt runs', async () => {
    writeFileSync(join(worktree, 'services/api/notes.txt'), 'base\nmore\n');
    expect(await attemptRepoStats(task(), running)).toEqual([
      { path: '.', baseBranch: 'main', stat: '' },
      { path: 'services/api', baseBranch: 'trunk', stat: '1\t0\tnotes.txt' },
    ]);
    expect((await attemptRepoDiffFiles(task(), running))!.map(({ repo, path }) => [repo, path])).toEqual([['services/api', 'notes.txt']]);
  });

  it('counts what a resumed Attempt adds after an earlier snapshot, and keeps that snapshot once the branch is merged', async () => {
    const childWorktree = join(worktree, 'services/api');
    writeFileSync(join(childWorktree, 'notes.txt'), 'base\nmore\n');
    git(childWorktree, 'commit', '-qam', 'work');
    const first = await snapshotRepoDiffs(task(), running);
    writeFileSync(join(childWorktree, 'notes.txt'), 'base\nmore\nand more\n');
    git(childWorktree, 'commit', '-qam', 'resumed work');

    const second = await snapshotRepoDiffs(task(), { ...running, repoDiffs: first });
    expect(second![1]!.stat).toBe('2\t0\tnotes.txt');

    git(api, 'merge', '-q', '--no-edit', branch);
    expect(await snapshotRepoDiffs(task(), { ...running, repoDiffs: second })).toEqual(second);
  });

  it('keeps the snapshot after the branch is merged and deleted, leaving out what the base gained meanwhile', async () => {
    writeFileSync(join(worktree, 'services/api/notes.txt'), 'base\nmore\n');
    git(join(worktree, 'services/api'), 'commit', '-qam', 'work');
    writeFileSync(join(api, 'other.txt'), 'other\n');
    git(api, 'add', 'other.txt');
    git(api, 'commit', '-q', '-m', 'other work');

    const repoDiffs = await snapshotRepoDiffs(task(), running);
    git(api, 'merge', '-q', '--no-edit', branch);
    git(api, 'worktree', 'remove', join(worktree, 'services/api'));
    git(api, 'branch', '-q', '-D', branch);

    expect(await snapshotRepoDiffs(task(), { ...running, repoDiffs })).toEqual(repoDiffs);
    const settled = { ...running, state: 'passed' as const, repoDiffs };
    expect((await attemptRepoStats(task(), settled))![1]).toEqual({ path: 'services/api', baseBranch: 'trunk', stat: '1\t0\tnotes.txt' });
    expect((await attemptRepoDiffFiles(task(), settled))!.map(({ repo, path }) => [repo, path])).toEqual([['services/api', 'notes.txt']]);
  });
});
