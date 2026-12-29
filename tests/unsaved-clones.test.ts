import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskWorktreeGit } from '../src/execution/task-worktree.js';
import { Git } from '../src/execution/git.js';
import { EpicWorktreePool } from '../src/execution/epic-worktree-pool.js';
import { trackerRef } from '../src/tracker/adapter.js';
import { WorktreeReconciler } from '../src/domain/worktree-reconciler.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function commit(dir: string, file: string): string {
  writeFileSync(join(dir, file), `${file}\n`);
  git(dir, 'add', file);
  git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', file);
  return git(dir, 'rev-parse', 'HEAD');
}

interface Fixture {
  repo: string;
  managedRoot: string;
  worktree: string;
  upstream: string;
  clone: string;
}

function fixture(...cloneArgs: string[]): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harmonic-unsaved-clones-')));
  roots.push(root);
  const repo = join(root, 'repo');
  const upstream = join(root, 'upstream');
  for (const dir of [repo, upstream]) {
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    commit(dir, 'README.md');
  }
  git(upstream, 'tag', 'v1');
  writeFileSync(join(repo, '.gitignore'), 'vendor/\nnode_modules/\n');
  git(repo, 'add', '.gitignore');
  commit(repo, 'app.txt');
  const managedRoot = join(root, 'worktrees');
  const worktree = join(managedRoot, 'task-7');
  git(repo, 'worktree', 'add', '-q', '-b', 'harmonic/task-7', worktree);
  const clone = join(worktree, 'vendor', 'lib');
  execFileSync('git', ['clone', '-q', ...cloneArgs, `file://${upstream}`, clone], { stdio: 'ignore' });
  return { repo, managedRoot, worktree, upstream, clone };
}

const remove = (f: Fixture, discardClones = false) => Git.removeWorktreeAndDeleteBranch(f.repo, f.worktree, 'harmonic/task-7', async () => true, { discardClones });

describe('a Task worktree holding a clone the agent made (#1051)', () => {
  it('is kept, commit included, while the clone has a commit on no remote', async () => {
    const f = fixture();
    const oid = commit(f.clone, 'work.txt');

    await expect(remove(f)).rejects.toThrow('vendor/lib (1 unpushed commit)');
    await expect(Git.removeWorktree(f.repo, f.worktree)).rejects.toThrow('vendor/lib (1 unpushed commit)');

    expect(git(f.clone, 'cat-file', '-t', oid)).toBe('commit');
    expect(git(f.repo, 'branch', '--list', 'harmonic/task-7')).not.toBe('');
  });

  it('is removed with the clone once everything is pushed', async () => {
    const f = fixture();
    git(f.clone, 'checkout', '-q', '-b', 'feature');
    commit(f.clone, 'work.txt');
    git(f.clone, 'push', '-q', 'origin', 'feature');

    await expect(remove(f)).resolves.toBe(true);
    expect(existsSync(f.worktree)).toBe(false);
  });

  it('is removed when the clone is a shallow, detached checkout of a tag', async () => {
    const f = fixture('--depth', '1', '--branch', 'v1');
    expect(await Git.unsavedClones(f.worktree)).toEqual([]);
    commit(f.clone, 'work.txt');
    expect(await Git.unsavedClones(f.worktree)).toEqual([{ path: 'vendor/lib', reason: '1 unpushed commit' }]);
  });

  it('counts uncommitted files, stashes and commits off the current branch', async () => {
    const f = fixture();
    writeFileSync(join(f.clone, 'a.txt'), 'a');
    writeFileSync(join(f.clone, 'b.txt'), 'b');
    expect(await Git.unsavedClones(f.worktree)).toEqual([{ path: 'vendor/lib', reason: '2 uncommitted files' }]);

    git(f.clone, 'checkout', '-q', '-b', 'side');
    commit(f.clone, 'a.txt');
    git(f.clone, 'checkout', '-q', 'main');
    expect(await Git.unsavedClones(f.worktree)).toEqual([{ path: 'vendor/lib', reason: '1 unpushed commit, 1 uncommitted file' }]);

    git(f.clone, 'branch', '-q', '-D', 'side');
    git(f.clone, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'stash', '-q', '-u');
    expect(await Git.unsavedClones(f.worktree)).toEqual([{ path: 'vendor/lib', reason: '1 stash' }]);
  });

  it('keeps a repository with no remote, one nested in a clean clone, and one git cannot read', async () => {
    const f = fixture();
    const scratch = join(f.worktree, 'vendor', 'scratch');
    execFileSync('git', ['init', '-q', '-b', 'main', scratch]);
    expect(await Git.unsavedClones(f.worktree)).toEqual([]);
    commit(scratch, 'only-here.txt');

    const nested = join(f.clone, 'deps', 'inner');
    writeFileSync(join(f.clone, '.git', 'info', 'exclude'), 'deps/\n');
    execFileSync('git', ['clone', '-q', `file://${f.upstream}`, nested], { stdio: 'ignore' });
    commit(nested, 'inner.txt');

    const broken = join(f.worktree, 'vendor', 'broken');
    execFileSync('git', ['clone', '-q', `file://${f.upstream}`, broken], { stdio: 'ignore' });
    rmSync(join(broken, '.git', 'HEAD'));

    expect(await Git.unsavedClones(f.worktree)).toEqual([
      { path: 'vendor/broken', reason: 'git could not read it' },
      { path: 'vendor/lib/deps/inner', reason: '1 unpushed commit' },
      { path: 'vendor/scratch', reason: '1 unpushed commit' },
    ]);
  });

  it('ignores linked worktrees, node_modules and a missing worktree', async () => {
    const f = fixture();
    git(f.upstream, 'worktree', 'add', '-q', '-b', 'linked', join(f.worktree, 'vendor', 'linked'));
    commit(join(f.worktree, 'vendor', 'linked'), 'linked.txt');
    mkdirSync(join(f.worktree, 'node_modules'));
    execFileSync('git', ['init', '-q', join(f.worktree, 'node_modules', 'pkg')]);
    commit(join(f.worktree, 'node_modules', 'pkg'), 'x.txt');

    expect(await Git.unsavedClones(f.worktree)).toEqual([]);
    expect(await Git.unsavedClones(join(f.managedRoot, 'gone'))).toEqual([]);
  });

  it('is removed when it holds a submodule or the empty .git file of a killed `worktree add`', async () => {
    const f = fixture();
    git(f.worktree, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', `file://${f.upstream}`, 'sub');
    mkdirSync(join(f.worktree, 'vendor', 'half'));
    writeFileSync(join(f.worktree, 'vendor', 'half', '.git'), '');

    await expect(remove(f)).resolves.toBe(true);
    expect(existsSync(f.worktree)).toBe(false);
  });

  describe('and a linked worktree whose HEAD git cannot read', () => {
    function linkedWithoutHead(): Fixture & { linked: string; adminDir: string } {
      const f = fixture();
      const linked = join(f.worktree, 'vendor', 'linked');
      git(f.upstream, 'worktree', 'add', '-q', '--detach', linked);
      commit(linked, 'only-here.txt');
      const adminDir = join(f.upstream, '.git', 'worktrees', 'linked');
      rmSync(join(adminDir, 'HEAD'));
      return { ...f, linked, adminDir };
    }

    it('is kept, because its commits cannot be checked', async () => {
      const f = linkedWithoutHead();

      expect(await Git.unsavedClones(f.worktree)).toEqual([{ path: 'vendor/linked', reason: 'git could not read it' }]);
      await expect(remove(f)).rejects.toThrow('vendor/linked (git could not read it)');
      expect(existsSync(join(f.linked, 'only-here.txt'))).toBe(true);
    });

    it('is removed when the `worktree add` that made it never finished', async () => {
      const f = linkedWithoutHead();
      writeFileSync(join(f.adminDir, 'locked'), 'initializing');

      await expect(remove(f)).resolves.toBe(true);
      expect(existsSync(f.worktree)).toBe(false);
    });
  });

  it('is removed when the caller explicitly discards its clones', async () => {
    const f = fixture();
    commit(f.clone, 'work.txt');
    await expect(remove(f, true)).resolves.toBe(true);
    expect(existsSync(f.worktree)).toBe(false);
  });

  it('is not discarded as an orphan while the clone has unsaved work', async () => {
    const f = fixture();
    commit(f.clone, 'work.txt');
    rmSync(join(f.worktree, '.git'));
    await expect(Git.clearUnusableWorktree(f.repo, f.worktree)).rejects.toThrow('vendor/lib (1 unpushed commit)');
    expect(existsSync(f.clone)).toBe(true);
  });

  it('is flagged by the reconciler for a finished or deleted Task, then removed once pushed', async () => {
    const f = fixture();
    git(f.clone, 'checkout', '-q', '-b', 'feature');
    commit(f.clone, 'work.txt');
    const reconciler = new WorktreeReconciler(async () => [], async () => [{ id: 1, workingDir: f.repo }], TaskWorktreeGit, f.managedRoot);

    await expect(reconciler.reconcile()).resolves.toEqual({ removed: 0, recreated: 0, flagged: 1 });
    expect(existsSync(f.clone)).toBe(true);

    git(f.clone, 'push', '-q', 'origin', 'feature');
    await expect(reconciler.reconcile()).resolves.toEqual({ removed: 1, recreated: 0, flagged: 0 });
  });

  it('is reset and reused by the next run of its Epic, clone untouched', async () => {
    const f = fixture();
    git(f.repo, 'branch', 'epic/42');
    const acquire = () => new EpicWorktreePool({ workspaceId: 1, worktreesDir: f.managedRoot }).acquire(f.repo, trackerRef('42'));
    const left = await acquire();
    const clone = join(left, 'vendor', 'lib');
    execFileSync('git', ['clone', '-q', `file://${f.upstream}`, clone], { stdio: 'ignore' });
    const oid = commit(clone, 'work.txt');
    writeFileSync(join(left, 'app.txt'), 'half-finished edit');
    writeFileSync(join(left, 'stray.txt'), 'stray');

    expect(await acquire()).toBe(left);
    expect(git(left, 'status', '--porcelain')).toBe('');
    expect(git(left, 'branch', '--show-current')).toBe('epic/42');
    expect(git(clone, 'cat-file', '-t', oid)).toBe('commit');
  });
});
