import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { baselineConfig } from '../src/config.js';
import { openAsyncDb, type AsyncDbHandle } from '../src/db/async.js';
import type { AttemptRow, TaskRepo, TaskRow } from '../src/db/schema.js';
import { AttemptStore } from '../src/domain/attempts.js';
import { SessionStore } from '../src/domain/sessions.js';
import { TaskService } from '../src/domain/tasks.js';
import { WorkflowStepRunStore } from '../src/domain/workflow-step-runs.js';
import { WorktreeInventory } from '../src/domain/worktree-inventory.js';
import { WorktreeReconciler } from '../src/domain/worktree-reconciler.js';
import { BranchRetirementCoordinator } from '../src/execution/branch-retirement.js';
import type { MergeCoordinator } from '../src/execution/merge-coordinator.js';
import { TurnCompletion } from '../src/execution/turn-completion.js';
import { ChildRepoUnusable, removeTaskWorktree, retireTaskWorktree, TaskWorktreeGit } from '../src/execution/task-worktree.js';
import { WorktreeKeptError } from '../src/execution/unsaved-clones.js';
import { withRepoLock } from '../src/execution/repo-lock.js';
import { WorkflowEngine } from '../src/execution/workflow-engine.js';
import { WorkspaceProvisioner } from '../src/execution/workspace-provisioner.js';
import { createWorktreeServices } from '../src/server/app-worktrees.js';
import { worktreeId } from '../src/domain/worktree-inventory.js';
import { createChildProcessSpawn } from '../src/verification/command-verifier.js';
import { allWorkspaces, makeSettingsStore, migratedDbTemplate, seedWorkspace, testSpawnProcessGroup } from './helpers.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const commitFile = (dir: string, file: string, content: string): string => {
  writeFileSync(join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `write ${file}`);
  return git(dir, 'rev-parse', 'HEAD');
};

const initRepo = (dir: string, branch: string): void => {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  commitFile(dir, 'shared.txt', `${branch}\n`);
};

const API = 'services/api';
const WEB = 'services/web';

describe('a Task worktree of a Home Repo (#1050)', () => {
  let dir: string;
  let home: string;
  let api: string;
  let web: string;
  let worktreesDir: string;
  let db: AsyncDbHandle;
  let tasks: TaskService;
  let attempts: AttemptStore;
  let provisioner: WorkspaceProvisioner;
  let task: TaskRow;
  let run: AttemptRow;
  let path: string;
  let branch: string;

  const repos = () => [[home, path], [api, join(path, API)], [web, join(path, WEB)]] as const;
  const hasBranch = (repo: string): boolean => git(repo, 'branch', '--list', branch) !== '';
  const registered = (repo: string): string[] => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).slice(1);
  const provision = async (resume = false) => provisioner.prepareWorkspace(task, await attempts.get(run.id), resume);

  const expectWhole = (): void => {
    for (const [repo, tree] of repos()) {
      expect(git(tree, 'symbolic-ref', '--short', 'HEAD')).toBe(branch);
      expect(realpathSync(git(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir'))).toBe(realpathSync(join(repo, '.git')));
      expect(git(tree, 'status', '--porcelain')).toBe('');
      expect(existsSync(join(tree, 'shared.txt'))).toBe(true);
      expect(registered(repo)).toHaveLength(1);
      expect(git(repo, 'worktree', 'list', '--porcelain')).not.toMatch(/^(locked|prunable)/m);
    }
  };
  const expectGone = (): void => {
    expect(existsSync(path)).toBe(false);
    for (const [repo] of repos()) {
      expect(hasBranch(repo)).toBe(false);
      expect(registered(repo)).toEqual([]);
    }
  };

  const engine = (steps: string, merged: string[] = [], failures: string[] = []): WorkflowEngine =>
    new WorkflowEngine({
      library: { getVersion: async (name, version) => ({ name, description: '', subject: 'ticket' as const, text: `name: flow\ndescription: test\nsteps:\n${steps}  - attempts:\n      max: 1\n      steps:\n        - id: noop\n          run: "true"\n`, version }) },
      stepRuns: new WorkflowStepRunStore(db),
      spawn: createChildProcessSpawn(testSpawnProcessGroup),
      secrets: async () => ({}),
      cwdFor: () => path,
      baseBranchFor: async () => 'main',
      mergeBranch: async () => { merged.push('home'); return { ok: true, mode: 'cas', oid: 'x', baseBranch: 'main', branch }; },
      agent: {} as never,
      escalate: async (_task, _run, reason) => { failures.push(reason); },
      complete: async () => undefined,
    });

  let template: string;

  beforeAll(() => {
    template = mkdtempSync(join(tmpdir(), 'harmonic-task-worktree-template-'));
    initRepo(template, 'main');
    commitFile(template, '.gitignore', '/services/api/\n/services/web/\n');
    initRepo(join(template, API), 'trunk');
    initRepo(join(template, WEB), 'stable');
  });
  afterAll(() => rmSync(template, { recursive: true, force: true }));

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'harmonic-task-worktree-')));
    home = join(dir, 'home');
    api = join(home, API);
    web = join(home, WEB);
    worktreesDir = join(dir, 'worktrees');
    cpSync(template, home, { recursive: true });
    mkdirSync(join(dir, 'data'));
    copyFileSync(await migratedDbTemplate(), join(dir, 'data', 'harmonic.db'));
    db = await openAsyncDb(join(dir, 'data'));
    await seedWorkspace(db, home);
    tasks = new TaskService(db, () => baselineConfig(), allWorkspaces(db, await makeSettingsStore(join(dir, 'data'))));
    attempts = new AttemptStore(db);
    provisioner = new WorkspaceProvisioner({
      attempts,
      sessionStore: new SessionStore(db),
      mergeCoordinator: { resolveBaseBranch: async () => 'main' } as unknown as MergeCoordinator,
      spawnProcessGroup: testSpawnProcessGroup,
      autoDrive: undefined,
      sessionRetirement: undefined,
      events: {},
      worktreesDir,
    });
    const created = await tasks.create({ prompt: 'p', isolationMode: 'worktree', workflow: 'flow' });
    task = (await tasks.claimReady(created.id))!;
    task = await tasks.pinWorkflow(task.id, 'flow@1', 'explicit');
    run = await attempts.create(task.id);
    path = join(worktreesDir, `task-${task.id}`);
    branch = `harmonic/task-${task.id}`;
  });
  afterEach(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('creating it again after a crash partway through', () => {
    const crashes: Record<string, () => void> = {
      'only the Home Repo worktree was created': () => { git(home, 'worktree', 'add', '-q', '-b', branch, path, 'main'); },
      'one Child Repo branch was cut without its worktree': () => {
        git(home, 'worktree', 'add', '-q', '-b', branch, path, 'main');
        git(api, 'branch', branch, 'trunk');
      },
      'a Child Repo worktree is half checked out and still locked': () => {
        git(home, 'worktree', 'add', '-q', '-b', branch, path, 'main');
        git(api, 'worktree', 'add', '-q', '-b', branch, join(path, API), 'trunk');
        writeFileSync(join(api, '.git/worktrees/api/locked'), 'initializing');
        rmSync(join(path, API, 'shared.txt'));
      },
      'a Child Repo worktree is locked and its directory never appeared': () => {
        git(home, 'worktree', 'add', '-q', '-b', branch, path, 'main');
        git(api, 'worktree', 'add', '-q', '-b', branch, join(path, API), 'trunk');
        writeFileSync(join(api, '.git/worktrees/api/locked'), 'initializing');
        rmSync(join(path, API), { recursive: true });
      },
      'the Home Repo worktree is half checked out and still locked': () => {
        git(home, 'worktree', 'add', '-q', '-b', branch, path, 'main');
        writeFileSync(join(home, `.git/worktrees/task-${task.id}/locked`), 'initializing');
        rmSync(join(path, 'shared.txt'));
      },
      'the whole directory is gone but every repo still lists it': () => {
        git(home, 'worktree', 'add', '-q', '-b', branch, path, 'main');
        git(api, 'worktree', 'add', '-q', '-b', branch, join(path, API), 'trunk');
        rmSync(path, { recursive: true });
      },
    };
    for (const [name, crash] of Object.entries(crashes)) {
      it(`converges when ${name}`, async () => {
        crash();
        await provision();
        expectWhole();
        await provision(true);
        expectWhole();
      });
    }

    it('keeps the commits already on a Child Repo branch', async () => {
      await provision();
      const oid = commitFile(join(path, API), 'feature.txt', 'work\n');
      rmSync(path, { recursive: true });
      await provision(true);
      expectWhole();
      expect(git(join(path, API), 'rev-parse', 'HEAD')).toBe(oid);
    });
  });

  describe('a symlink where a Child Repo worktree belongs', () => {
    const links: Record<string, (target: string) => void> = {
      'on the Child Repo path': (target) => {
        rmSync(join(path, API), { recursive: true });
        symlinkSync(join(target, API), join(path, API));
      },
      'on its parent directory': (target) => {
        rmSync(join(path, 'services'), { recursive: true });
        symlinkSync(join(target, 'services'), join(path, 'services'));
      },
    };
    for (const [name, link] of Object.entries(links)) {
      it(`${name} never lets removal reach the live clone`, async () => {
        await provision();
        writeFileSync(join(api, 'live.txt'), 'x\n');
        link(home);
        await retireTaskWorktree(home, path, branch, async () => true);
        expect(existsSync(join(api, 'live.txt'))).toBe(true);
        expect(existsSync(join(api, '.git/HEAD'))).toBe(true);
        expectGone();
      });

      it(`${name} never lets removal reach another Task's worktree`, async () => {
        await provision();
        const other = join(worktreesDir, 'task-999');
        git(home, 'worktree', 'add', '-q', '-b', 'harmonic/task-999', other, 'main');
        git(api, 'worktree', 'add', '-q', '-b', 'harmonic/task-999', join(other, API), 'trunk');
        link(other);
        await removeTaskWorktree(home, path);
        expect(git(join(other, API), 'symbolic-ref', '--short', 'HEAD')).toBe('harmonic/task-999');
        expect(existsSync(path)).toBe(false);
      });

      it(`${name} is replaced by a real worktree when the Task runs again`, async () => {
        await provision();
        link(home);
        await provision(true);
        expectWhole();
        expect(git(api, 'symbolic-ref', '--short', 'HEAD')).toBe('trunk');
      });
    }
  });

  describe('a Child Repo that was cloned afresh under a Task worktree', () => {
    beforeEach(async () => {
      await provision();
      writeFileSync(join(path, API, 'left.txt'), 'x\n');
      renameSync(api, join(dir, 'moved-api'));
      git(dir, 'clone', '-q', join(dir, 'moved-api'), api);
    });

    it('keeps the worktree on removal, because its edits can no longer be checked', async () => {
      await expect(removeTaskWorktree(home, path)).rejects.toThrow('services/api');
      expect(existsSync(join(path, API, 'left.txt'))).toBe(true);
    });

    it('keeps the worktree when the Task runs again', async () => {
      await expect(provision(true)).rejects.toThrow(WorktreeKeptError);
      expect(existsSync(join(path, API, 'left.txt'))).toBe(true);
    });
  });

  describe('a Child Repo that cannot be checked out', () => {
    it('is refused by name when the ignore rule is not committed, rather than showing up as untracked work', async () => {
      rmSync(join(home, '.gitignore'));
      commitFile(home, 'other.txt', 'x\n');
      writeFileSync(join(home, '.gitignore'), '/services/api/\n/services/web/\n');
      await expect(provision()).rejects.toThrow(ChildRepoUnusable);
      await expect(provision()).rejects.toThrow(/services\/api.*gitignore/);
    });

    it('is refused by name when its base branch or its clone is gone', async () => {
      git(api, 'branch', '-m', 'trunk', 'renamed');
      await expect(provision()).rejects.toThrow(/services\/api.*trunk/);
      git(api, 'branch', '-m', 'renamed', 'trunk');
      rmSync(web, { recursive: true });
      await expect(provision()).rejects.toThrow(/services\/web.*no longer exists/);
    });

    it('is left out of the Task when it has no commits to branch from', async () => {
      const empty = join(home, 'services/empty');
      mkdirSync(empty);
      git(empty, 'init', '-q', '-b', 'main');
      commitFile(home, '.gitignore', '/services/api/\n/services/web/\n/services/empty/\n');
      const other = (await tasks.claimReady((await tasks.create({ prompt: 'q', isolationMode: 'worktree' })).id))!;
      expect(other.repos!.map((repo: TaskRepo) => repo.path)).toEqual(['.', API, WEB]);
    });
  });

  it('gives the Attempt a candidate when only a Child Repo has a commit, and none when nothing changed', async () => {
    const workspace = await provision();
    await new TurnCompletion({ attempts }).stampVerifiedHead({ run, workspace });
    expect((await attempts.get(run.id)).verifiedHeadOid).toBeNull();
    commitFile(join(path, API), 'feature.txt', 'work\n');
    await new TurnCompletion({ attempts }).stampVerifiedHead({ run, workspace: await provision(true) });
    expect((await attempts.get(run.id)).verifiedHeadOid).toBe(git(path, 'rev-parse', 'HEAD'));
  });

  describe('the rebase step', () => {
    const rebase = '  - id: rebase\n    uses: rebase\n';
    const lastStep = async (id: string) => (await new WorkflowStepRunStore(db).listForTask(task.id)).findLast((step) => step.stepId === id)!;

    it('rebases every repo onto its own base branch', async () => {
      await provision();
      commitFile(path, 'home-work.txt', 'x\n');
      commitFile(join(path, API), 'api-work.txt', 'x\n');
      const moved = { home: commitFile(home, 'home-base.txt', 'x\n'), api: commitFile(api, 'api-base.txt', 'x\n'), web: commitFile(web, 'web-base.txt', 'x\n') };
      await engine(rebase).run(task, run);

      expect((await lastStep('rebase')).outcome).toBe('pass');
      expect(git(path, 'rev-parse', 'HEAD~1')).toBe(moved.home);
      expect(git(join(path, API), 'rev-parse', 'HEAD~1')).toBe(moved.api);
      expect(git(join(path, WEB), 'rev-parse', 'HEAD')).toBe(moved.web);
    });

    it('names the conflicting Child Repo and its file, and leaves no rebase in progress', async () => {
      await provision();
      const tip = commitFile(join(path, API), 'shared.txt', 'task\n');
      commitFile(api, 'shared.txt', 'base\n');
      const failures: string[] = [];
      await engine(rebase, [], failures).run(task, run);

      const step = await lastStep('rebase');
      expect(step.outcome).toBe('conflict');
      expect(step.summary).toBe('rebase conflict in Child Repo services/api: shared.txt');
      expect(JSON.parse(step.outputs as unknown as string)).toMatchObject({ conflictedFiles: ['services/api/shared.txt'] });
      expect(failures.join()).toContain('services/api');
      expect(git(join(path, API), 'symbolic-ref', '--short', 'HEAD')).toBe(branch);
      expect(git(join(path, API), 'rev-parse', 'HEAD')).toBe(tip);
    });
  });

  it('merges when only a Child Repo has commits, even if its worktree has left the branch', async () => {
    await provision();
    commitFile(join(path, API), 'feature.txt', 'work\n');
    git(join(path, API), 'checkout', '-q', '--detach', 'trunk');
    const merged: string[] = [];
    await engine('  - id: publish\n    uses: merge\n', merged).run(task, await attempts.get(run.id));
    expect(merged).toEqual(['home']);
  });

  it('fails the merge step before publishing anything when a Child Repo has commits off the branch', async () => {
    await provision();
    git(join(path, API), 'checkout', '-q', '--detach');
    commitFile(join(path, API), 'feature.txt', 'work\n');
    const merged: string[] = [];
    const failures: string[] = [];
    await engine('  - id: publish\n    uses: merge\n', merged, failures).run(task, await attempts.get(run.id));
    expect(merged).toEqual([]);
    expect(failures.join()).toContain(`these Child Repos have commits that are not on ${branch}: services/api`);
  });

  it('pushes local Child Repo commits before the merge when the workflow also uses a pod', async () => {
    await provision();
    for (const [name, repo, base] of [['home', home, 'main'], ['api', api, 'trunk'], ['web', web, 'stable']] as const) {
      const origin = join(dir, `${name}-origin.git`);
      git(repo, 'init', '-q', '--bare', origin);
      git(repo, 'remote', 'add', 'origin', origin);
      git(repo, 'push', '-q', 'origin', base);
    }
    const tip = commitFile(join(path, API), 'feature.txt', 'work\n');
    const merged: string[] = [];
    const failures: string[] = [];
    await engine('  - id: remote\n    if: "false"\n    run: "true"\n    runs_on: cluster\n  - id: publish\n    uses: merge\n', merged, failures).run(task, await attempts.get(run.id));
    expect(failures).toEqual([]);
    expect(merged).toEqual(['home']);
    expect(git(join(dir, 'api-origin.git'), 'rev-parse', branch)).toBe(tip);
  });

  it('publishes when no Child Repo has commits, even after its base moved', async () => {
    await provision();
    commitFile(api, 'base.txt', 'x\n');
    const merged: string[] = [];
    await engine('  - id: rebase\n    uses: rebase\n  - id: publish\n    uses: merge\n', merged).run(task, await attempts.get(run.id));
    expect(merged).toEqual(['home']);
  });

  describe('removing it', () => {
    const cleanup = '  - id: cleanup\n    uses: cleanup\n';
    const clean = async () => engine(cleanup).run(task, await attempts.get(run.id));

    it('leaves no worktree or branch in any repo', async () => {
      await provision();
      await clean();
      expectGone();
    });

    it('finishes a removal that stopped after one Child Repo', async () => {
      await provision();
      git(api, 'worktree', 'remove', '--force', join(path, API));
      await clean();
      expectGone();
    });

    it('keeps the branch of a Child Repo whose commits exist nowhere else, and says so', async () => {
      await provision();
      const oid = commitFile(join(path, API), 'feature.txt', 'work\n');
      await clean();
      expect(existsSync(path)).toBe(false);
      expect(git(api, 'rev-parse', branch)).toBe(oid);
      expect(hasBranch(web)).toBe(false);
      expect(hasBranch(home)).toBe(false);
      const [step] = await new WorkflowStepRunStore(db).listForTask(task.id);
      expect(step!.summary).toContain('kept the branch in services/api');
    });

    it('keeps every repo when a clone inside a Child Repo holds unsaved work', async () => {
      await provision();
      initRepo(join(path, API, 'vendor'), 'main');
      await expect(removeTaskWorktree(home, path)).rejects.toThrow('services/api/vendor');
      for (const [repo] of repos()) expect(registered(repo)).toHaveLength(1);
    });

    it('deletes every branch, commits included, when an operator closes the Task', async () => {
      await provision();
      commitFile(join(path, API), 'feature.txt', 'work\n');
      await provisioner.cleanupClosed(task, undefined);
      expectGone();
    });

    it('keeps unmerged Home Repo commits too when the merge step was skipped over', async () => {
      await provision();
      const oid = commitFile(path, 'feature.txt', 'work\n');
      await clean();
      expect(existsSync(path)).toBe(false);
      expect(git(home, 'rev-parse', branch)).toBe(oid);
      expect(hasBranch(api)).toBe(false);
    });

    it('finishes when a Child Repo worktree has lost its .git file', async () => {
      await provision();
      rmSync(join(path, API, '.git'));
      await clean();
      expectGone();
    });

    for (const [name, file] of [['a Child Repo', join(API, 'x.txt')], ['the Home Repo', 'x.txt']] as const) {
      it(`keeps the worktree when ${name} has commits on a detached HEAD that no branch holds`, async () => {
        await provision();
        const tree = dirname(join(path, file));
        git(tree, 'checkout', '-q', '--detach');
        const oid = commitFile(tree, 'x.txt', 'x\n');
        await expect(removeTaskWorktree(home, path)).rejects.toThrow('1 commit on no branch');
        await clean();
        expect(git(tree, 'rev-parse', 'HEAD')).toBe(oid);
      });
    }

    for (const [name, child] of [['the Home Repo', ''], ['a Child Repo', API]] as const) {
      it(`leaves the worktree untouched when an operator locked the one of ${name}`, async () => {
        await provision();
        const tree = join(path, child);
        git(tree, 'worktree', 'lock', '--reason', 'mine', tree);
        await expect(removeTaskWorktree(home, path)).rejects.toThrow(`${child || '.'} (locked: mine)`);
        await expect(retireTaskWorktree(home, path, branch, async () => true)).rejects.toThrow('locked: mine');
        git(tree, 'worktree', 'unlock', tree);
        expectWhole();
      });
    }

    it('keeps the worktree when a Child Repo worktree has a damaged .git file', async () => {
      await provision();
      writeFileSync(join(path, API, 'left.txt'), 'x\n');
      writeFileSync(join(path, API, '.git'), 'gitdir: junk');
      await expect(removeTaskWorktree(home, path)).rejects.toThrow('services/api (git could not read it)');
      await expect(provision(true)).rejects.toThrow('git could not read it');
      expect(existsSync(join(path, API, 'left.txt'))).toBe(true);
    });

    it('finishes when the Home Repo worktree has a damaged .git file', async () => {
      await provision();
      writeFileSync(join(path, '.git'), 'junk');
      await clean();
      expectGone();
    });

    it('deletes a Child Repo branch still registered to a directory that is gone', async () => {
      await provision();
      rmSync(path, { recursive: true });
      git(home, 'worktree', 'prune');
      await provisioner.cleanupClosed(task, undefined);
      expectGone();
    });

    it('keeps a worktree whose Child Repo was moved away, because its edits can no longer be checked', async () => {
      await provision();
      writeFileSync(join(path, API, 'left.txt'), 'x\n');
      renameSync(api, join(dir, 'moved-api'));
      await expect(removeTaskWorktree(home, path)).rejects.toThrow('services/api');
      expect(existsSync(join(path, API, 'left.txt'))).toBe(true);
    });

    it('holds the Home Repo lock from the last liveness check until the worktree is gone', async () => {
      await provision();
      const order: string[] = [];
      let checked!: () => void;
      const livenessChecked = new Promise<void>((resolve) => { checked = resolve; });
      const provisioned = livenessChecked.then(() => withRepoLock(home, async () => { order.push(existsSync(path) ? 'saw a live worktree' : 'saw it gone'); }));
      await retireTaskWorktree(home, path, branch, async () => { checked(); return true; });
      await provisioned;
      expect(order).toEqual(['saw it gone']);
    });

    it('retires a leftover Child Repo branch once the finished Task is contained in its base', async () => {
      await provision();
      await removeTaskWorktree(home, path);
      expect(hasBranch(api)).toBe(true);
      const store = { listAll: async () => [], get: async () => task };
      await new BranchRetirementCoordinator(store, store).onAttemptSettled({ ...task, state: 'done' }, { ...(await attempts.get(run.id)), state: 'passed' });
      expectGone();
    });
  });

  describe('the reconciler and Operations', () => {
    const reconciler = (active: boolean) =>
      new WorktreeReconciler(async () => (active ? [{ id: task.id, workspaceId: 1, repos: task.repos }] : []), async () => [{ id: 1, workingDir: home }], TaskWorktreeGit, worktreesDir);
    const inventory = () => new WorktreeInventory(async () => [{ id: 1, workingDir: home }], async () => [{ ...task, origin: 'mirrored', trackerParent: null, trackerTitle: 'T' }], TaskWorktreeGit, worktreesDir);

    it('recreates a live Task\'s missing Child Repo worktree', async () => {
      await provision();
      rmSync(join(path, API), { recursive: true });
      await expect(reconciler(true).reconcile()).resolves.toEqual({ removed: 0, recreated: 1, flagged: 0 });
      expectWhole();
      await expect(reconciler(true).reconcile()).resolves.toEqual({ removed: 0, recreated: 0, flagged: 0 });
    });

    it('recreates a live Task\'s whole missing worktree as one', async () => {
      await provision();
      await removeTaskWorktree(home, path);
      await expect(reconciler(true).reconcile()).resolves.toEqual({ removed: 0, recreated: 1, flagged: 0 });
      expectWhole();
    });

    it('ignores a live Task\'s nested worktree when the Child Repo is a Workspace of its own', async () => {
      await provision();
      const childWorkspace = async () => [{ id: 2, workingDir: api }];
      await expect(new WorktreeReconciler(async () => [], childWorkspace, TaskWorktreeGit, worktreesDir).reconcile()).resolves.toEqual({ removed: 0, recreated: 0, flagged: 0 });
      await expect(new WorktreeInventory(childWorkspace, async () => [], TaskWorktreeGit, worktreesDir).snapshot()).resolves.toEqual([]);
    });

    it('still lists a worktree an agent added inside its own Task worktree', async () => {
      await provision();
      git(path, 'worktree', 'add', '-q', '-b', 'extra', join(path, 'extra'));
      expect((await inventory().snapshot()).map((entry) => entry.path)).toEqual([path, join(path, 'extra')]);
    });

    it('removes a finished Task\'s worktree from every repo', async () => {
      await provision();
      await expect(reconciler(false).reconcile()).resolves.toEqual({ removed: 1, recreated: 0, flagged: 0 });
      expectGone();
    });

    it('keeps a finished Task\'s worktree whole when only a Child Repo is dirty', async () => {
      await provision();
      writeFileSync(join(path, API, 'left.txt'), 'x\n');
      await expect(reconciler(false).reconcile()).resolves.toEqual({ removed: 0, recreated: 0, flagged: 1 });
      for (const [repo] of repos()) expect(registered(repo)).toHaveLength(1);
    });

    it('lists one entry that counts every repo\'s changes, names them for cleanup, and force-removes them all', async () => {
      await provision();
      writeFileSync(join(path, 'home.txt'), 'x\n');
      commitFile(join(path, API), 'feature.txt', 'work\n');
      writeFileSync(join(path, API, 'left.txt'), 'x\n');
      const entries = await inventory().snapshot();
      expect(entries).toEqual([expect.objectContaining({ path, branch, state: 'Dirty', dirty: true, changeCount: 2 })]);

      const workspace = { id: 1, workingDir: home };
      const services = createWorktreeServices({
        workspaces: { list: async () => [workspace], get: async () => workspace },
        tasks: { list: async () => [task] },
        bus: { emit: () => undefined },
        worktreesDir,
        managedWorktreesRoot: worktreesDir,
      } as unknown as Parameters<typeof createWorktreeServices>[0]);
      const id = worktreeId(entries[0]!);
      expect(await services.dirtyWorktreeFiles(id)).toEqual({ files: ['home.txt', 'services/api/left.txt'], clones: [] });
      expect(await services.forceCleanupWorktree(id)).toBe(true);
      expectGone();
    });
  });
});
