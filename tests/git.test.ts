import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { Git, isAutostashSaveRace } from '../src/execution/git.js';
import { OperationRegistry, startOperation } from '../src/telemetry/operations.js';
import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

describe('isAutostashSaveRace (rebaseOnto retries a hook-induced autostash-save failure, not a real conflict)', () => {
  it('matches the autostash save failure a concurrent worktree writer causes', () => {
    const msg =
      "git rebase --autostash abc123 failed: error: Entry 'web/src/components/x.tsx' not uptodate. Cannot merge.\nCannot save the current worktree state\nfatal: Cannot autostash";
    expect(isAutostashSaveRace(msg)).toBe(true);
  });

  it('does NOT match a genuine rebase conflict, so real conflicts are never retried', () => {
    const msg = 'git rebase --autostash abc123 failed: CONFLICT (content): Merge conflict in base.txt';
    expect(isAutostashSaveRace(msg)).toBe(false);
  });
});

describe('git-branch', () => {
  const raw = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

  function makeRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'harmonic-gitbranch-'));
    execFileSync('git', ['init', '-b', 'main', dir], { encoding: 'utf8' });
    raw(dir, 'config', 'user.name', 'Test');
    raw(dir, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(dir, 'README.md'), '# repo\n');
    raw(dir, 'add', '-A');
    raw(dir, 'commit', '-m', 'init');
    return dir;
  }

  describe('Git branch primitives (issue #159)', () => {
    it('branchExists is true for a real branch, false for an absent one — never throws', async () => {
      const dir = makeRepo();
      try {
        expect(await Git.branchExists(dir, 'main')).toBe(true);
        expect(await Git.branchExists(dir, 'epic/42')).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('createBranch cuts a bare ref from a start point without checking it out', async () => {
      const dir = makeRepo();
      try {
        await Git.createBranch(dir, 'epic/42', 'main');
        expect(await Git.branchExists(dir, 'epic/42')).toBe(true);
        expect(raw(dir, 'rev-parse', 'epic/42')).toBe(raw(dir, 'rev-parse', 'main'));
        expect(await Git.currentBranch(dir)).toBe('main');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('createBranch fails when the branch already exists (guard with branchExists)', async () => {
      const dir = makeRepo();
      try {
        await Git.createBranch(dir, 'epic/42', 'main');
        await expect(Git.createBranch(dir, 'epic/42', 'main')).rejects.toThrow();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('deleteBranch removes a branch', async () => {
      const dir = makeRepo();
      try {
        await Git.createBranch(dir, 'epic/42', 'main');
        await Git.deleteBranch(dir, 'epic/42');
        expect(await Git.branchExists(dir, 'epic/42')).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    describe('ref writes wait out a ref lock held briefly by another git process', () => {
      const holdLock = (dir: string, ref: string, ms: number): Promise<void> => {
        const lock = join(dir, '.git', `${ref}.lock`);
        mkdirSync(dirname(lock), { recursive: true });
        writeFileSync(lock, '');
        return new Promise((resolve) => setTimeout(() => {
          rmSync(lock, { force: true });
          resolve();
        }, ms));
      };

      it('deleteBranch retires the branch once the lock is released', async () => {
        const dir = makeRepo();
        try {
          raw(dir, 'branch', 'harmonic/task-2-run-1');
          const released = holdLock(dir, 'refs/heads/harmonic/task-2-run-1', 400);
          await Git.deleteBranch(dir, 'harmonic/task-2-run-1');
          await released;
          expect(await Git.branchExists(dir, 'harmonic/task-2-run-1')).toBe(false);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('createBranch cuts the branch once the lock is released', async () => {
        const dir = makeRepo();
        try {
          const released = holdLock(dir, 'refs/heads/epic/10', 400);
          await Git.createBranch(dir, 'epic/10', 'main');
          await released;
          expect(raw(dir, 'rev-parse', 'epic/10')).toBe(raw(dir, 'rev-parse', 'main'));
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('casUpdateRef publishes once the lock is released', async () => {
        const dir = makeRepo();
        try {
          const old = raw(dir, 'rev-parse', 'main');
          raw(dir, 'commit', '--allow-empty', '-m', 'next');
          const next = raw(dir, 'rev-parse', 'HEAD');
          raw(dir, 'update-ref', 'refs/heads/main', old);
          const released = holdLock(dir, 'refs/heads/main', 400);
          expect(await Git.casUpdateRef(dir, 'main', next, old)).toEqual({ ok: true });
          await released;
          expect(raw(dir, 'rev-parse', 'main')).toBe(next);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('deleteBranch still fails, leaving the branch, when the lock is never released', async () => {
        const dir = makeRepo();
        try {
          raw(dir, 'branch', 'harmonic/task-2-run-1');
          writeFileSync(join(dir, '.git', 'refs', 'heads', 'harmonic', 'task-2-run-1.lock'), '');
          await expect(Git.deleteBranch(dir, 'harmonic/task-2-run-1')).rejects.toThrow(/lock/);
          expect(await Git.branchExists(dir, 'harmonic/task-2-run-1')).toBe(true);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }, 15_000);
    });
  });

  describe('Git.mergeNoFf waits out an index.lock held briefly by another git process', () => {
    const setup = () => {
      const dir = makeRepo();
      raw(dir, 'checkout', '-b', 'feature');
      writeFileSync(join(dir, 'f.txt'), 'x\n');
      raw(dir, 'add', '-A');
      raw(dir, 'commit', '-m', 'feature');
      raw(dir, 'checkout', 'main');
      return dir;
    };

    it('merges once the lock is released', async () => {
      const dir = setup();
      try {
        const lock = join(dir, '.git', 'index.lock');
        writeFileSync(lock, '');
        setTimeout(() => rmSync(lock, { force: true }), 400);
        const result = await Git.mergeNoFf(dir, 'feature');
        expect(result).toMatchObject({ ok: true });
        expect(raw(dir, 'rev-list', '--parents', '-n1', 'HEAD').split(' ')).toHaveLength(3);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('reports a failure, leaving the tree untouched, when the lock is never released', async () => {
      const dir = setup();
      try {
        writeFileSync(join(dir, '.git', 'index.lock'), '');
        const result = await Git.mergeNoFf(dir, 'feature');
        expect(result).toMatchObject({ ok: false, conflict: false });
        expect(existsSync(join(dir, 'f.txt'))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 15_000);
  });

  describe('Git.commitAll / Git.commitPaths return the new HEAD oid, or null when nothing was committed', () => {
    it('commitAll returns the new HEAD oid for a dirty tree, and rev-parses to it', async () => {
      const dir = makeRepo();
      try {
        writeFileSync(join(dir, 'f.txt'), 'a\n');
        const oid = await Git.commitAll(dir, 'snapshot');
        expect(oid).toBe(raw(dir, 'rev-parse', 'HEAD'));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('commitAll returns null on a clean tree, committing nothing', async () => {
      const dir = makeRepo();
      try {
        const before = raw(dir, 'rev-parse', 'HEAD');
        expect(await Git.commitAll(dir, 'snapshot')).toBeNull();
        expect(raw(dir, 'rev-parse', 'HEAD')).toBe(before);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('commitPaths commits only the given paths, leaving other staged work staged', async () => {
      const dir = makeRepo();
      try {
        writeFileSync(join(dir, 'operator.txt'), 'mine\n');
        await Git.stage(dir, ['operator.txt']);
        writeFileSync(join(dir, 'f.txt'), 'x\n');
        await Git.commitPaths(dir, ['f.txt'], 'add f');
        expect(await Git.commitPaths(dir, ['f.txt'], 'nothing changed')).toBeNull();
        expect(raw(dir, 'show', '--format=', '--name-only', 'HEAD')).toBe('f.txt');
        expect(raw(dir, 'diff', '--cached', '--name-only')).toBe('operator.txt');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('commitPaths returns the new HEAD oid for a real change, null for an empty path list or no staged change', async () => {
      const dir = makeRepo();
      try {
        expect(await Git.commitPaths(dir, [], 'no paths')).toBeNull();

        writeFileSync(join(dir, 'f.txt'), 'a\n');
        const oid = await Git.commitPaths(dir, ['f.txt'], 'add f');
        expect(oid).toBe(raw(dir, 'rev-parse', 'HEAD'));

        expect(await Git.commitPaths(dir, ['f.txt'], 'nothing changed')).toBeNull();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('Git.isContentContained (issue #218)', () => {
    it('is true when the branch is an ancestor (merge-merged)', async () => {
      const dir = makeRepo();
      try {
        raw(dir, 'checkout', '-b', 'feature');
        writeFileSync(join(dir, 'f.txt'), 'a\n');
        raw(dir, 'add', '-A');
        raw(dir, 'commit', '-m', 'feat');
        raw(dir, 'checkout', 'main');
        raw(dir, 'merge', '--ff-only', 'feature');
        expect(await Git.isAncestor(dir, 'main', 'feature')).toBe(true);
        expect(await Git.isContentContained(dir, 'main', 'feature')).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('is true when the content is squash-merged but the tip is NOT an ancestor', async () => {
      const dir = makeRepo();
      try {
        raw(dir, 'checkout', '-b', 'feature');
        writeFileSync(join(dir, 'f.txt'), 'a\n');
        raw(dir, 'add', '-A');
        raw(dir, 'commit', '-m', 'feat 1');
        writeFileSync(join(dir, 'f.txt'), 'a\nb\n');
        raw(dir, 'add', '-A');
        raw(dir, 'commit', '-m', 'feat 2');
        raw(dir, 'checkout', 'main');
        writeFileSync(join(dir, 'f.txt'), 'a\nb\n');
        raw(dir, 'add', '-A');
        raw(dir, 'commit', '-m', 'squash of feature');
        expect(await Git.isAncestor(dir, 'main', 'feature')).toBe(false);
        expect(await Git.isContentContained(dir, 'main', 'feature')).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('is false when the branch adds net-new content not in the default branch', async () => {
      const dir = makeRepo();
      try {
        raw(dir, 'checkout', '-b', 'feature');
        writeFileSync(join(dir, 'g.txt'), 'new\n');
        raw(dir, 'add', '-A');
        raw(dir, 'commit', '-m', 'feat');
        raw(dir, 'checkout', 'main');
        expect(await Git.isContentContained(dir, 'main', 'feature')).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('is false on a merge conflict (divergent edits) — never throws', async () => {
      const dir = makeRepo();
      try {
        raw(dir, 'checkout', '-b', 'feature');
        writeFileSync(join(dir, 'README.md'), '# feat\n');
        raw(dir, 'add', '-A');
        raw(dir, 'commit', '-m', 'feat edit');
        raw(dir, 'checkout', 'main');
        writeFileSync(join(dir, 'README.md'), '# main\n');
        raw(dir, 'add', '-A');
        raw(dir, 'commit', '-m', 'main edit');
        expect(await Git.isContentContained(dir, 'main', 'feature')).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe('git-rebase', () => {
  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

  const tmpDirs: string[] = [];
  const tmpPath = (prefix: string) => {
    const p = mkdtempSync(join(tmpdir(), prefix));
    tmpDirs.push(p);
    return p;
  };

  function makeRepo(): string {
    const dir = tmpPath('harmonic-rebase-repo-');
    execFileSync('git', ['init', '-b', 'main', dir], { encoding: 'utf8' });
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(dir, 'base.txt'), 'base\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'A: init base.txt');
    return dir;
  }

  function addBranchWorktree(repo: string, branch: string, from = 'main'): string {
    const wt = join(tmpPath('harmonic-rebase-wt-'), 'wt');
    git(repo, 'worktree', 'add', '-b', branch, wt, from);
    return wt;
  }

  const oid = (dir: string, rev: string) => git(dir, 'rev-parse', rev);

  afterAll(() => {
    for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  });

  describe('Git.rebaseOnto (issue #160)', () => {
    it('clean rebase: replays the feature commit onto the moved base tip', async () => {
      const repo = makeRepo();
      const featureWt = addBranchWorktree(repo, 'feature');
      writeFileSync(join(featureWt, 'feature.txt'), 'feature work\n');
      git(featureWt, 'add', '-A');
      git(featureWt, 'commit', '-m', 'B: add feature.txt');

      writeFileSync(join(repo, 'other.txt'), 'other\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-m', 'C: add other.txt on main');
      const baseTip = oid(repo, 'main');

      const out = await Git.rebaseOnto(featureWt, baseTip);

      expect(out).toMatchObject({ ok: true });
      if (!out.ok) throw new Error('expected ok:true');
      expect(out.rebasedTip).toBe(oid(featureWt, 'HEAD'));
      expect(await Git.isAncestor(featureWt, out.rebasedTip, baseTip)).toBe(true);
      expect(git(featureWt, 'show', 'HEAD:other.txt')).toBe('other');
      expect(git(featureWt, 'show', 'HEAD:feature.txt')).toBe('feature work');
      expect(git(featureWt, 'status', '--porcelain')).toBe('');
      expect(await Git.isDirty(featureWt)).toBe(false);
    });

    it('conflict rebase: returns the conflict signal and leaves the rebase in progress for the agent; the branch itself is untouched', async () => {
      const repo = makeRepo();
      const featureWt = addBranchWorktree(repo, 'feature');
      writeFileSync(join(featureWt, 'base.txt'), 'feature version\n');
      git(featureWt, 'add', '-A');
      git(featureWt, 'commit', '-m', 'B: change base.txt on feature');
      const featureTipBefore = oid(featureWt, 'HEAD');

      writeFileSync(join(repo, 'base.txt'), 'main version\n');
      git(repo, 'commit', '-am', 'C: change base.txt on main');
      const baseTip = oid(repo, 'main');

      const out = await Git.rebaseOnto(featureWt, baseTip);

      expect(out).toMatchObject({ ok: false, conflict: true });
      expect('detail' in out && out.detail).toMatch(/CONFLICT/);
      expect(oid(repo, 'feature')).toBe(featureTipBefore);
      expect(oid(featureWt, 'REBASE_HEAD')).toBe(featureTipBefore);
      expect(git(featureWt, 'status', '--porcelain')).toMatch(/^UU base\.txt/m);

      git(repo, 'reset', '--hard', `${baseTip}~1`);
      const again = await Git.rebaseOnto(featureWt, oid(repo, 'main'));
      expect(again).toMatchObject({ ok: true, rebasedTip: featureTipBefore });
      expect(git(featureWt, 'status', '--porcelain')).toBe('');
      expect(() => git(featureWt, 'rev-parse', '--verify', 'REBASE_HEAD')).toThrow();
    });

    it('autostash: a dirty tracked file at rebase start rebases cleanly and the dirty change is still uncommitted afterwards', async () => {
      const repo = makeRepo();
      const featureWt = addBranchWorktree(repo, 'feature');
      writeFileSync(join(featureWt, 'feature.txt'), 'feature work\n');
      git(featureWt, 'add', '-A');
      git(featureWt, 'commit', '-m', 'B: add feature.txt');

      writeFileSync(join(repo, 'other.txt'), 'other\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-m', 'C: add other.txt on main');
      const baseTip = oid(repo, 'main');

      writeFileSync(join(featureWt, 'feature.txt'), 'feature work, dirty edit\n');
      writeFileSync(join(featureWt, 'untracked.txt'), 'untracked scratch\n');
      expect(git(featureWt, 'status', '--porcelain')).not.toBe('');

      const out = await Git.rebaseOnto(featureWt, baseTip);

      expect(out).toMatchObject({ ok: true });
      if (!out.ok) throw new Error('expected ok:true');
      expect(await Git.isAncestor(featureWt, out.rebasedTip, baseTip)).toBe(true);
      expect(git(featureWt, 'status', '--porcelain')).not.toBe('');
      expect(git(featureWt, 'diff', 'feature.txt')).toContain('feature work, dirty edit');
      expect(readFileSync(join(featureWt, 'untracked.txt'), 'utf8')).toBe('untracked scratch\n');
    });

    it('autostash conflict: a dirty change that conflicts with the rebased onto returns ok:false, conflict:true and leaves the work in the tree', async () => {
      const repo = makeRepo();
      const featureWt = addBranchWorktree(repo, 'feature');
      writeFileSync(join(featureWt, 'other.txt'), 'feature version of other\n');
      git(featureWt, 'add', '-A');
      git(featureWt, 'commit', '-m', 'B: add other.txt on feature');

      writeFileSync(join(repo, 'base.txt'), 'main version\n');
      git(repo, 'commit', '-am', 'C: change base.txt on main');
      const baseTip = oid(repo, 'main');

      writeFileSync(join(featureWt, 'base.txt'), 'dirty conflicting edit\n');
      expect(git(featureWt, 'status', '--porcelain')).not.toBe('');

      const out = await Git.rebaseOnto(featureWt, baseTip);

      expect(out).toMatchObject({ ok: false, conflict: true });
      expect(git(featureWt, 'diff', '--name-only', '--diff-filter=U')).toBe('base.txt');
      expect(readFileSync(join(featureWt, 'base.txt'), 'utf8')).toMatch(/<<<<<<</);
      expect(readFileSync(join(featureWt, 'base.txt'), 'utf8')).toContain('dirty conflicting edit');
    });

    it('unresolved autostash conflict left from an earlier rebaseOnto: a later call also returns ok:false, conflict:true instead of erroring', async () => {
      const repo = makeRepo();
      const featureWt = addBranchWorktree(repo, 'feature');
      writeFileSync(join(featureWt, 'other.txt'), 'feature version of other\n');
      git(featureWt, 'add', '-A');
      git(featureWt, 'commit', '-m', 'B: add other.txt on feature');

      writeFileSync(join(repo, 'base.txt'), 'main version\n');
      git(repo, 'commit', '-am', 'C: change base.txt on main');
      const baseTip = oid(repo, 'main');

      writeFileSync(join(featureWt, 'base.txt'), 'dirty conflicting edit\n');

      const first = await Git.rebaseOnto(featureWt, baseTip);
      expect(first).toMatchObject({ ok: false, conflict: true });
      const headAfterFirst = git(featureWt, 'rev-parse', 'HEAD');

      const second = await Git.rebaseOnto(featureWt, baseTip);

      expect(second).toMatchObject({ ok: false, conflict: true });
      expect(git(featureWt, 'rev-parse', 'HEAD')).toBe(headAfterFirst);
      expect(git(featureWt, 'diff', '--name-only', '--diff-filter=U')).toBe('base.txt');
      expect(readFileSync(join(featureWt, 'base.txt'), 'utf8')).toMatch(/<<<<<<</);
      expect(readFileSync(join(featureWt, 'base.txt'), 'utf8')).toContain('dirty conflicting edit');
    });
  });
});

describe('git-operations', () => {
  const providers: NodeTracerProvider[] = [];
  const tmpDirs: string[] = [];

  afterEach(async () => {
    trace.disable();
    await Promise.all(providers.splice(0).map((provider) => provider.shutdown()));
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function git(dir: string, ...args: string[]): string {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  }

  function makeRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'harmonic-git-operations-'));
    tmpDirs.push(dir);
    execFileSync('git', ['init', '-b', 'main', dir], { encoding: 'utf8' });
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(dir, 'base.txt'), 'base\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'initial');
    return dir;
  }

  function installOperations() {
    const exporter = new InMemorySpanExporter();
    const registry = new OperationRegistry();
    const provider = new NodeTracerProvider({ spanProcessors: [registry, new SimpleSpanProcessor(exporter)] });
    provider.register();
    providers.push(provider);
    return exporter;
  }

  describe('Git operation instrumentation (issue #287)', () => {
    it('records branch-cut, worktree, merge, rebase, and fast-forward as children of the active operation', async () => {
      const exporter = installOperations();
      const repo = makeRepo();
      const worktreeRoot = mkdtempSync(join(tmpdir(), 'harmonic-git-operations-wt-'));
      tmpDirs.push(worktreeRoot);
      const featurePath = join(worktreeRoot, 'feature');
      const parent = startOperation({ type: 'attempt', attributes: {} });

      await parent.run(async () => {
        await Git.createBranch(repo, 'preview', 'main');
        await Git.addWorktree(repo, featurePath, 'feature', 'main');
        writeFileSync(join(featurePath, 'feature.txt'), 'feature\n');
        git(featurePath, 'add', '-A');
        git(featurePath, 'commit', '-m', 'feature');
        writeFileSync(join(repo, 'other.txt'), 'other\n');
        git(repo, 'add', '-A');
        git(repo, 'commit', '-m', 'main moves');
        await Git.rebaseOnto(featurePath, await Git.revParse(repo, 'main'));
        await Git.ffOnly(repo, await Git.revParse(repo, 'feature'));
      });
      parent.end();

      const spans = exporter.getFinishedSpans();
      const parentSpan = spans.find((span) => span.name === 'harmonic.attempt');
      if (!parentSpan) throw new Error('Expected parent operation span');
      for (const name of ['harmonic.git.branch-cut', 'harmonic.git.rebase', 'harmonic.git.ff-only']) {
        expect(spans.find((span) => span.name === name)?.parentSpanContext?.spanId).toBe(parentSpan.spanContext().spanId);
        expect(spans.find((span) => span.name === name)?.attributes['git.result']).toBe('ok');
      }
      expect(spans.find((span) => span.name === 'harmonic.git.branch-cut')?.attributes).toMatchObject({
        'git.branch': 'preview',
        'git.ref': 'main',
      });
    });

    it('marks a git failure as ERROR with its reason', async () => {
      const exporter = installOperations();
      const repo = makeRepo();
      const worktreeRoot = mkdtempSync(join(tmpdir(), 'harmonic-git-operations-conflict-'));
      tmpDirs.push(worktreeRoot);
      const featurePath = join(worktreeRoot, 'feature');
      await Git.addWorktree(repo, featurePath, 'feature', 'main');
      writeFileSync(join(featurePath, 'base.txt'), 'feature version\n');
      git(featurePath, 'add', '-A');
      git(featurePath, 'commit', '-m', 'feature conflict');
      writeFileSync(join(repo, 'base.txt'), 'main version\n');
      git(repo, 'commit', '-am', 'main conflict');
      const parent = startOperation({ type: 'merge', attributes: {} });

      const result = await parent.run(() => Git.rebaseOnto(featurePath, git(repo, 'rev-parse', 'main')));
      parent.end();

      expect(result.ok).toBe(false);
      const span = exporter.getFinishedSpans().find((candidate) => candidate.name === 'harmonic.git.rebase');
      expect(span?.status.code).toBe(2);
      expect(span?.status.message).toContain('git rebase');
      expect(span?.attributes).toMatchObject({
        'git.branch': 'HEAD',
        'git.result': 'error',
      });
    });

    it('does not create a standalone operation without an active Operation parent', async () => {
      const exporter = installOperations();
      const repo = makeRepo();

      await Git.ffOnly(repo, git(repo, 'rev-parse', 'main'));

      expect(exporter.getFinishedSpans()).toEqual([]);
    });
  });

  describe('Git.dirtyFiles', () => {
    it('lists the current paths for tracked, untracked, and renamed changes', async () => {
      const repo = makeRepo();
      writeFileSync(join(repo, 'base.txt'), 'changed\n');
      writeFileSync(join(repo, 'untracked.txt'), 'new\n');
      git(repo, 'mv', 'base.txt', 'renamed.txt');

      await expect(Git.dirtyFiles(repo)).resolves.toEqual(['renamed.txt', 'untracked.txt']);
    });

    it('keeps the full path when the first record is an unstaged modification (" M")', async () => {
      const repo = makeRepo();
      writeFileSync(join(repo, 'base.txt'), 'changed\n');

      await expect(Git.dirtyFiles(repo)).resolves.toEqual(['base.txt']);
    });
  });

  describe('Git.changeCount', () => {
    it('counts changes without rewriting the index, so it never contends for index.lock with a merge in that worktree', async () => {
      const repo = makeRepo();
      writeFileSync(join(repo, 'untracked.txt'), 'new\n');
      const future = new Date(Date.now() + 60_000);
      utimesSync(join(repo, 'base.txt'), future, future);
      const index = join(repo, '.git', 'index');
      const before = statSync(index);

      await expect(Git.changeCount(repo)).resolves.toBe(1);

      const after = statSync(index);
      expect({ ino: after.ino, mtimeMs: after.mtimeMs }).toEqual({ ino: before.ino, mtimeMs: before.mtimeMs });
    });
  });

  describe('worktreeDiff — live diff of a running Run against its fork point', () => {
    it('includes committed AND uncommitted tracked changes', async () => {
      const repo = makeRepo();
      const forkPoint = git(repo, 'rev-parse', 'HEAD');
      const wt = mkdtempSync(join(tmpdir(), 'harmonic-git-operations-livewt-'));
      tmpDirs.push(wt);
      await Git.addWorktree(repo, wt, 'work', 'main');
      writeFileSync(join(wt, 'committed.txt'), 'committed\n');
      git(wt, 'add', '-A');
      git(wt, 'commit', '-m', 'committed work');
      writeFileSync(join(wt, 'base.txt'), 'edited but not committed\n');

      const base = await Git.mergeBase(repo, 'main', 'work');
      expect(base).toBe(forkPoint);

      const stat = await Git.worktreeDiffStat(wt, base);
      const unified = await Git.worktreeDiffUnified(wt, base);
      expect(stat).toContain('committed.txt');
      expect(stat).toContain('base.txt');
      expect(unified).toContain('edited but not committed');
    });

    it('surfaces in-progress work the committed base...branch range misses (the task-340 bug)', async () => {
      const repo = makeRepo();
      const wt = mkdtempSync(join(tmpdir(), 'harmonic-git-operations-livewt2-'));
      tmpDirs.push(wt);
      await Git.addWorktree(repo, wt, 'work2', 'main');
      writeFileSync(join(wt, 'base.txt'), 'uncommitted only\n');

      expect(await Git.diffStat(repo, 'main', 'work2')).toBe('');
      const base = await Git.mergeBase(repo, 'main', 'work2');
      expect(await Git.worktreeDiffStat(wt, base)).toContain('base.txt');
    });
  });

  describe('Git.diffMergeCommit — the frozen whole-Epic diff from a merge commit (ADR-0018)', () => {
    it('diffs the merge commit\'s first parent against its second, surviving the feature branch\'s own deletion', async () => {
      const repo = makeRepo();
      git(repo, 'checkout', '-b', 'feature', 'main');
      writeFileSync(join(repo, 'feature.txt'), 'from the feature branch\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-m', 'feature work');
      git(repo, 'checkout', 'main');
      git(repo, 'merge', '--no-ff', '-m', 'merge feature', 'feature');
      const mergeOid = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'branch', '-D', 'feature');

      const diff = await Git.diffMergeCommit(repo, mergeOid);
      expect(diff).toContain('feature.txt');
      expect(diff).toContain('+from the feature branch');
    });
  });

  describe('isValidWorktree / clearUnusableWorktree — orphaned per-task worktree heal (Task 340)', () => {
    it('heals a deregistered-but-present worktree so a later rebase succeeds', async () => {
      const repo = makeRepo();
      const root = mkdtempSync(join(tmpdir(), 'harmonic-git-operations-orphan-'));
      tmpDirs.push(root);
      const wt = join(root, 'task-1');
      await Git.addWorktree(repo, wt, 'harmonic/task-1', 'main');
      expect(await Git.isValidWorktree(repo, wt)).toBe(true);

      rmSync(join(wt, '.git'), { recursive: true, force: true });
      rmSync(join(repo, '.git', 'worktrees', 'task-1'), { recursive: true, force: true });
      expect(await Git.isValidWorktree(repo, wt)).toBe(false);
      const baseOid = git(repo, 'rev-parse', 'main');
      const brokenRebase = await Git.rebaseOnto(wt, baseOid);
      expect(brokenRebase.ok).toBe(false);

      await Git.clearUnusableWorktree(repo, wt);
      expect(existsSync(wt)).toBe(false);
      await Git.addWorktreeCheckout(repo, wt, 'harmonic/task-1');
      expect(await Git.isValidWorktree(repo, wt)).toBe(true);

      writeFileSync(join(repo, 'moved.txt'), 'moved\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-m', 'advance base');
      const movedOid = git(repo, 'rev-parse', 'main');
      const healedRebase = await Git.rebaseOnto(wt, movedOid);
      expect(healedRebase.ok).toBe(true);
    });

    it('removeWorktree leaves no orphaned directory behind', async () => {
      const repo = makeRepo();
      const root = mkdtempSync(join(tmpdir(), 'harmonic-git-operations-rm-'));
      tmpDirs.push(root);
      const wt = join(root, 'task-2');
      await Git.addWorktree(repo, wt, 'harmonic/task-2', 'main');
      expect(existsSync(wt)).toBe(true);
      await Git.removeWorktree(repo, wt);
      expect(existsSync(wt)).toBe(false);
    });

    it('removeWorktreeAndDeleteBranch still deletes the branch when the worktree was already removed', async () => {
      const repo = makeRepo();
      const root = mkdtempSync(join(tmpdir(), 'harmonic-git-operations-rmboth-'));
      tmpDirs.push(root);
      const wt = join(root, 'task-3');
      await Git.addWorktree(repo, wt, 'harmonic/task-3', 'main');
      await Git.removeWorktree(repo, wt);

      expect(await Git.removeWorktreeAndDeleteBranch(repo, wt, 'harmonic/task-3', async () => true)).toBe(true);
      expect(git(repo, 'branch', '--list', 'harmonic/task-3')).toBe('');
      expect(await Git.removeWorktreeAndDeleteBranch(repo, wt, 'harmonic/task-3', async () => true)).toBe(true);
    });
  });
});
