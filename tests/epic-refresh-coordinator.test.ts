import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EpicRefresh, type EpicRefreshOutcome } from '../src/execution/epic-coordinator.js';
import { type MergeIntoBaseOutcome } from '../src/execution/branch-merge.js';
import { openAsyncDb, type AsyncDbHandle } from '../src/db/async.js';
import { baselineConfig } from '../src/config.js';
import { TaskService } from '../src/domain/tasks.js';
import { WorkspaceService } from '../src/domain/workspaces.js';
import { AttemptStore } from '../src/domain/attempts.js';
import { Runner } from '../src/execution/runner.js';
import { TrackerEpicService } from '../src/tracker/epic-service.js';
import { mirrorScan } from '../src/tracker/mirror.js';
import { type Ticket, trackerRef, type TrackerRef } from '../src/tracker/adapter.js';
import { type CriticDriveRequest } from '../src/verification/critic.js';
import { type SettingsStore } from '../src/server/settings-store.js';
import { TaskArchive } from '../src/archive/task-archive.js';
import { EpicMergeEventStore } from '../src/domain/epic-merge-events.js';
import { executionPlumbing, allWorkspaces, makeSettingsStore, waitFor, seedWorkspace } from './helpers.js';
import { bundledEnginePrompts } from '../src/domain/bundled-prompts.js';
import { engineWiring, epicWorkflow, WORKFLOW_NAME } from './fixtures/epic-engine-harness.js';
import { epicRefreshWorktreePath, sweepOrphanedEpicRefreshWorktrees } from '../src/execution/epic-refresh-sweep.js';

const fakeGit = { revParse: async () => 'develop-tip' };

const ticket = (over: Partial<Ticket>): Ticket => ({
  ref: trackerRef(100),
  title: 'A ticket',
  state: 'open',
  body: '',
  createdAt: '2026-08-07T00:00:00Z',
  closedAt: null,
  labels: [],
  assignees: [],
  parent: null,
  blockedBy: [],
  blocking: [],
  isMap: false,
  url: 'https://github.com/mintopia/harmonic/issues/100',
  ...over,
});

const conflict = (detail = 'both changed package.json'): MergeIntoBaseOutcome => ({
  ok: false,
  reason: 'conflict',
  detail,
});

describe('EpicRefresh', () => {
  it('merges develop into an integration branch under the repo lock', async () => {
    const calls: string[] = [];
    const coordinator = new EpicRefresh({
      git: fakeGit,
      merge: async ({ baseBranch, branch }) => {
        calls.push(`${baseBranch}<-${branch}`);
        return { ok: true, mode: 'cas', oid: 'merge-oid', baseBranch, branch };
      },
      dispatchResolve: async () => ({ status: 'dispatched' }),
      escalate: () => {},
    });

    await expect(coordinator.refresh({ ref: trackerRef(42), repoDir: '/repo', defaultBranch: 'develop' })).resolves.toEqual({
      status: 'refreshed', oid: 'merge-oid',
    });
    expect(calls).toEqual(['epic/42<-develop']);
  });

  it('dispatches exactly one resolution turn, then escalates the Epic with the recorded conflict', async () => {
    const outcomes = [conflict('first conflict'), conflict('second conflict')];
    const resolutions: string[] = [];
    const escalations: Array<{ ref: TrackerRef; reason: string }> = [];
    const coordinator = new EpicRefresh({
      git: fakeGit,
      merge: async () => outcomes.shift()!,
      dispatchResolve: async (_target, detail) => {
        resolutions.push(detail);
        return { status: 'dispatched' };
      },
      escalate: (ref, reason) => { escalations.push({ ref, reason }); },
    });

    await expect(coordinator.refresh({ ref: trackerRef(7), repoDir: '/repo', defaultBranch: 'develop' })).resolves.toEqual({
      status: 'resolving', detail: 'first conflict',
    });
    await expect(coordinator.completeTurn({ ref: trackerRef(7), repoDir: '/repo', defaultBranch: 'develop' })).resolves.toMatchObject({
      status: 'escalated',
    });
    expect(resolutions).toEqual(['first conflict']);
    expect(escalations).toEqual([{ ref: '7', reason: expect.stringContaining('second conflict') }]);
  });

  it('does not attempt a merge or escalate while a corrective turn is in flight', async () => {
    let merges = 0;
    const escalations: string[] = [];
    const coordinator = new EpicRefresh({
      git: fakeGit,
      merge: async () => { merges += 1; return conflict(); },
      dispatchResolve: async () => ({ status: 'dispatched' }),
      escalate: (_ref, reason) => { escalations.push(reason); },
    });
    const target = { ref: trackerRef(21), repoDir: '/repo', defaultBranch: 'develop' };

    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'resolving' });
    expect(merges).toBe(1);
    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'resolving' });
    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'resolving' });
    expect(merges).toBe(1);
    expect(escalations).toEqual([]);

    await expect(coordinator.completeTurn(target)).resolves.toMatchObject({ status: 'escalated' });
    expect(merges).toBe(2);
    expect(escalations).toEqual([expect.stringContaining('still conflicts after corrective turn')]);
  });

  it('skips a repeat refresh against the same base OID within the backoff, and retries once the base moves or the backoff passes', async () => {
    let merges = 0;
    let tip = 'base-1';
    let clock = 0;
    const coordinator = new EpicRefresh({
      git: { revParse: async () => tip },
      merge: async () => { merges += 1; return { ok: false, reason: 'stale-base', detail: 'boom' }; },
      dispatchResolve: async () => ({ status: 'dispatched' }),
      escalate: () => {},
      now: () => clock,
      backoffMs: 1000,
    });
    const target = { ref: trackerRef(22), repoDir: '/repo', defaultBranch: 'develop' };

    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'escalated' });
    expect(merges).toBe(1);
    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'backing-off' });
    expect(merges).toBe(1);
    tip = 'base-2';
    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'escalated' });
    expect(merges).toBe(2);
    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'backing-off' });
    clock = 1000;
    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'escalated' });
    expect(merges).toBe(3);
  });

  it('serializes refreshes on the same base repo', async () => {
    let release!: () => void;
    const first = new Promise<void>((resolve) => { release = resolve; });
    const starts: number[] = [];
    const coordinator = new EpicRefresh({
      git: fakeGit,
      merge: async () => {
        starts.push(starts.length + 1);
        if (starts.length === 1) await first;
        return { ok: true, mode: 'cas', oid: `oid-${starts.length}`, baseBranch: 'epic/9', branch: 'develop' };
      },
      dispatchResolve: async () => ({ status: 'dispatched' }),
      escalate: () => {},
    });

    const one = coordinator.refresh({ ref: trackerRef(9), repoDir: '/repo', defaultBranch: 'develop' });
    const two = coordinator.refresh({ ref: trackerRef(9), repoDir: '/repo', defaultBranch: 'develop' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(starts).toEqual([1]);
    release();
    await Promise.all([one, two]);
    expect(starts).toEqual([1, 2]);
  });

  it('defers a checked-out integration branch instead of falsely escalating it', async () => {
    const escalations: string[] = [];
    const coordinator = new EpicRefresh({
      git: fakeGit,
      merge: async () => ({ ok: false, reason: 'fallback-pr-manual', detail: 'branch is checked out' }),
      dispatchResolve: async () => ({ status: 'dispatched' }),
      escalate: (_ref, reason) => { escalations.push(reason); },
    });

    await expect(coordinator.refresh({ ref: trackerRef(12), repoDir: '/repo', defaultBranch: 'develop' })).resolves.toEqual({
      status: 'deferred', reason: 'branch is checked out',
    });
    expect(escalations).toEqual([]);
  });

  it('starts no corrective turn while the Epic is integrating, which has the branch checked out', async () => {
    const dispatches: string[] = [];
    let integrating = true;
    const coordinator = new EpicRefresh({
      git: fakeGit,
      merge: async () => conflict('refresh conflict'),
      dispatchResolve: async (_target, detail) => { dispatches.push(detail); return { status: 'dispatched' }; },
      escalate: () => {},
      isIntegrating: () => integrating,
    });
    const target = { ref: trackerRef(23), repoDir: '/repo', defaultBranch: 'develop' };

    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'deferred' });
    expect(dispatches).toEqual([]);
    integrating = false;
    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'resolving' });
  });

  it('does not record a resolution attempt until dispatch succeeds', async () => {
    const dispatches: string[] = [];
    const escalations: string[] = [];
    const coordinator = new EpicRefresh({
      git: fakeGit,
      merge: async () => conflict('refresh conflict'),
      dispatchResolve: async (_target, detail) => {
        dispatches.push(detail);
        if (dispatches.length === 1) throw new Error('no corrective turn was dispatched');
        return { status: 'dispatched' };
      },
      escalate: (_ref, reason) => { escalations.push(reason); },
    });
    const target = { ref: trackerRef(13), repoDir: '/repo', defaultBranch: 'develop' };

    await expect(coordinator.refresh(target)).rejects.toThrow('no corrective turn was dispatched');
    await expect(coordinator.refresh(target)).resolves.toEqual({
      status: 'resolving', detail: 'refresh conflict',
    });
    expect(dispatches).toEqual(['refresh conflict', 'refresh conflict']);
    expect(escalations).toEqual([]);
  });

  it('returns an escalation when no running member can host a refresh resolution, and backs off rather than re-dispatching on the same base', async () => {
    const coordinator = new EpicRefresh({
      git: fakeGit,
      merge: async () => conflict('refresh conflict'),
      dispatchResolve: async () => ({
        status: 'escalated',
        reason: 'no active Epic member is available to resolve refresh conflict for epic/14',
      }),
      escalate: () => {},
    });
    const target = { ref: trackerRef(14), repoDir: '/repo', defaultBranch: 'develop' };

    await expect(coordinator.refresh(target)).resolves.toEqual({
      status: 'escalated',
      reason: 'no active Epic member is available to resolve refresh conflict for epic/14',
    });
    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'backing-off' });
  });
});

describe('epic refresh corrective turn (issue #315)', () => {
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

  let dir: string;
  let repo: string;
  let asyncDb: AsyncDbHandle;
  let settingsStore: SettingsStore;
  let tasks: TaskService;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'harmonic-epic-refresh-'));
    asyncDb = await openAsyncDb(dir);
    await seedWorkspace(asyncDb);
    settingsStore = await makeSettingsStore(dir);
    tasks = new TaskService(asyncDb, () => baselineConfig(), allWorkspaces(asyncDb, settingsStore));
    repo = join(dir, 'repo');
    execFileSync('git', ['init', '-b', 'develop', repo], { encoding: 'utf8' });
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(repo, 'shared.txt'), 'base\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'init');
    git(repo, 'branch', 'epic/5');
    writeFileSync(join(repo, 'shared.txt'), 'develop change\n');
    git(repo, 'commit', '-am', 'develop side');
    const epicWt = join(dir, 'epic-seed');
    git(repo, 'worktree', 'add', epicWt, 'epic/5');
    writeFileSync(join(epicWt, 'shared.txt'), 'epic change\n');
    git(epicWt, 'commit', '-am', 'epic side');
    git(repo, 'worktree', 'remove', '--force', epicWt);
  });
  afterEach(async () => {
    await asyncDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function makeRunner(drive: (req: CriticDriveRequest) => Promise<void>, archive?: TaskArchive): Runner {
    return new Runner(tasks, asyncDb, () => baselineConfig(), {
      ...executionPlumbing(),
      archive,
      worktreesDir: join(dir, 'worktrees'),
      criticDrive: {
        run: async (req) => {
          await drive(req);
          return { output: 'done', permissionRequests: [] };
        },
      },
    });
  }

  async function runningMember(baseBranch: string): Promise<void> {
    const task = await tasks.create({ prompt: 'member work' });
    await tasks.setBaseBranch(task.id, baseBranch);
    await tasks.setState(task.id, 'working');
  }

  const epicTickets = (): Ticket[] => [
    ticket({ ref: trackerRef(5), title: 'Resolver epic' }),
    ticket({ ref: trackerRef(6), parent: trackerRef(5) }),
  ];

  /** Mirrors a done, worktree-mode member for Epic 5 onto `workspaceId`, so the
   * whole-Epic integrate gate opens without a force override. */
  async function readyEpicMember(workspaceId: number, tickets: Ticket[]): Promise<void> {
    const mirrored = await mirrorScan(tasks, tickets, workspaceId);
    const member = mirrored.find((t) => t.trackerRef === trackerRef(6))!;
    await tasks.update(member.id, { isolationMode: 'worktree' });
    await tasks.setState(member.id, 'done');
  }

  describe('routed by the Epic Routing Label (ADR-0049)', () => {
    const routedConfig = () => ({
      ...baselineConfig(),
      routingLabels: [
        { label: 'reasoning', harness: 'claude' as const, model: 'claude-opus-5-5' },
        { label: 'cheap', harness: 'codex' as const, model: 'cheap-model' },
      ],
    });

    async function refreshOn(epicLabels: string[], config = routedConfig()) {
      const routedTasks = new TaskService(asyncDb, () => config, allWorkspaces(asyncDb, settingsStore));
      const workspaceId = (await allWorkspaces(asyncDb, settingsStore)())[0]!.id;
      const memberTicket = ticket({ ref: trackerRef(6), parent: trackerRef(5), labels: ['cheap'] });
      const mirrored = await mirrorScan(routedTasks, [ticket({ ref: trackerRef(5), labels: epicLabels }), memberTicket], workspaceId);
      const member = mirrored.find((t) => t.trackerRef === trackerRef(6))!;
      await routedTasks.setBaseBranch(member.id, 'epic/5');
      await routedTasks.setState(member.id, 'working');
      const driveCalls: CriticDriveRequest[] = [];
      const escalations: string[] = [];
      let retried = false;
      const runner = new Runner(routedTasks, asyncDb, () => config, {
        ...executionPlumbing(),
        worktreesDir: join(dir, 'worktrees'),
        criticDrive: {
          run: async (req) => {
            driveCalls.push(req);
            writeFileSync(join(req.cwd, 'shared.txt'), 'resolved\n');
            git(req.cwd, 'add', '-A');
            git(req.cwd, 'commit', '--no-edit');
            return { output: 'done', permissionRequests: [] };
          },
        },
      });
      git(repo, 'checkout', '--detach');
      const outcome = await runner.enqueueEpicRefreshResolution(
        { ref: trackerRef(5), workspaceId, repoDir: repo, defaultBranch: 'develop' },
        'both changed shared.txt',
        (_ref, reason) => { escalations.push(reason); },
        async () => { retried = true; },
      );
      if (outcome.status === 'dispatched') await waitFor(async () => retried);
      return { outcome, driveCalls, escalations };
    }

    it('an Epic labelled reasoning refreshes on the reasoning route while its member is labelled cheap', async () => {
      const { driveCalls, escalations } = await refreshOn(['epic', 'reasoning']);
      expect(escalations).toEqual([]);
      expect(driveCalls.map((c) => [c.harnessId, c.model])).toEqual([['claude', 'claude-opus-5-5']]);
    });

    it('an unlabelled Epic refreshes on the defaults while a cheap-labelled member works', async () => {
      const config = routedConfig();
      const { driveCalls } = await refreshOn(['epic'], config);
      expect(driveCalls.map((c) => [c.harnessId, c.model])).toEqual([[config.defaults.harness, config.harnesses[config.defaults.harness]!.defaultModel]]);
    });

    it('escalates the Epic when its routed Harness is not configured', async () => {
      const config = routedConfig();
      delete (config.harnesses as Record<string, unknown>).claude;
      const { outcome, driveCalls, escalations } = await refreshOn(['epic', 'reasoning'], config);
      expect(outcome.status).toBe('escalated');
      expect(driveCalls).toEqual([]);
      expect(escalations[0]).toContain("Routing Label 'reasoning' needs Harness 'claude', which is not configured.");
    });
  });

  it('conflict → one corrective turn against epic/<ref> → the refresh completes', async () => {
    const driveCalls: CriticDriveRequest[] = [];
    const escalations: string[] = [];
    const retryOutcomes: EpicRefreshOutcome[] = [];
    const runner = makeRunner(async (req) => {
      driveCalls.push(req);
      expect(git(req.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('epic/5');
      expect(git(req.cwd, 'status', '--porcelain')).toContain('UU shared.txt');
      writeFileSync(join(req.cwd, 'shared.txt'), 'resolved\n');
      git(req.cwd, 'add', '-A');
      git(req.cwd, 'commit', '--no-edit');
    });
    await runningMember('epic/5');
    git(repo, 'checkout', '--detach');

    const target = { ref: trackerRef(5), repoDir: repo, defaultBranch: 'develop' };
    const coordinator: EpicRefresh = new EpicRefresh({
      dispatchResolve: (t, detail) =>
        runner.enqueueEpicRefreshResolution({ ...t, workspaceId: 1 }, detail, (_ref, reason) => { escalations.push(reason); }, async () => {
          const outcome = await coordinator.completeTurn(t);
          retryOutcomes.push(outcome);
          return outcome;
        }),
      escalate: (_ref, reason) => { escalations.push(reason); },
    });

    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'resolving' });

    await waitFor(async () => retryOutcomes.length === 1);
    expect(retryOutcomes[0]).toMatchObject({ status: 'refreshed' });
    expect(driveCalls).toHaveLength(1);
    expect(driveCalls[0]!.cwd).toContain('epic-refresh-5');
    expect(escalations).toEqual([]);
    git(repo, 'merge-base', '--is-ancestor', 'develop', 'epic/5');
    expect(git(repo, 'worktree', 'list').split('\n').filter(Boolean)).toHaveLength(1);
    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'refreshed' });
  });

  it('removes a stale epic-refresh worktree left by a restart and dispatches a fresh turn', async () => {
    const driveCalls: CriticDriveRequest[] = [];
    const retryOutcomes: EpicRefreshOutcome[] = [];
    const escalations: string[] = [];
    const runner = makeRunner(async (req) => {
      driveCalls.push(req);
      writeFileSync(join(req.cwd, 'shared.txt'), 'resolved\n');
      git(req.cwd, 'add', '-A');
      git(req.cwd, 'commit', '--no-edit');
    });
    await runningMember('epic/5');
    git(repo, 'checkout', '--detach');

    const stale = join(dir, 'worktrees', 'epic-refresh-5');
    mkdirSync(join(dir, 'worktrees'), { recursive: true });
    git(repo, 'worktree', 'add', stale, 'epic/5');
    expect(() => git(stale, 'merge', 'develop')).toThrow();
    expect(git(stale, 'status', '--porcelain')).toContain('UU shared.txt');

    const target = { ref: trackerRef(5), repoDir: repo, defaultBranch: 'develop' };
    const coordinator: EpicRefresh = new EpicRefresh({
      dispatchResolve: (t, detail) =>
        runner.enqueueEpicRefreshResolution({ ...t, workspaceId: 1 }, detail, (_ref, reason) => coordinator.escalateTurn(t, reason), async () => {
          const outcome = await coordinator.completeTurn(t);
          retryOutcomes.push(outcome);
          return outcome;
        }),
      escalate: (_ref, reason) => { escalations.push(reason); },
    });

    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'resolving' });
    await waitFor(async () => retryOutcomes.length === 1);
    expect(retryOutcomes[0]).toMatchObject({ status: 'refreshed' });
    expect(driveCalls).toHaveLength(1);
    expect(escalations).toEqual([]);
    expect(existsSync(stale)).toBe(false);
    expect(git(repo, 'worktree', 'list').split('\n').filter(Boolean)).toHaveLength(1);
  });

  it('an unresolved corrective turn re-conflicts and escalates, leaving no worktree and no stranded flag', async () => {
    const escalations: string[] = [];
    const retryOutcomes: EpicRefreshOutcome[] = [];
    const runner = makeRunner(async () => {
    });
    await runningMember('epic/5');
    git(repo, 'checkout', '--detach');

    const target = { ref: trackerRef(5), repoDir: repo, defaultBranch: 'develop' };
    const coordinator: EpicRefresh = new EpicRefresh({
      dispatchResolve: (t, detail) =>
        runner.enqueueEpicRefreshResolution({ ...t, workspaceId: 1 }, detail, (_ref, reason) => { escalations.push(reason); }, async () => {
          const outcome = await coordinator.completeTurn(t);
          retryOutcomes.push(outcome);
          return outcome;
        }),
      escalate: (_ref, reason) => { escalations.push(reason); },
    });

    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'resolving' });

    await waitFor(async () => retryOutcomes.length === 1);
    expect(retryOutcomes[0]).toMatchObject({ status: 'escalated' });
    expect(escalations).toHaveLength(1);
    expect(escalations[0]).toContain('still conflicts after corrective turn');
    expect(git(repo, 'worktree', 'list').split('\n').filter(Boolean)).toHaveLength(1);
  });

  it('dispatch failure (integration branch missing) escalates with the conflict detail before any flag is set', async () => {
    const runner = makeRunner(async () => {
      throw new Error('the corrective turn must not run when the worktree cannot be prepared');
    });
    await runningMember('epic/9');

    const outcome = await runner.enqueueEpicRefreshResolution(
      { ref: trackerRef(9), repoDir: repo, defaultBranch: 'develop', workspaceId: 1 },
      'both changed shared.txt',
      () => {},
      async () => {
        throw new Error('retry must not run for a failed dispatch');
      },
    );
    expect(outcome.status).toBe('escalated');
    expect(outcome).toMatchObject({ reason: expect.stringContaining('both changed shared.txt') });
    expect(git(repo, 'worktree', 'list').split('\n').filter(Boolean)).toHaveLength(1);
  });

  it('a finished Epic with no running member still resolves via the default harness', async () => {
    const driveCalls: CriticDriveRequest[] = [];
    const escalations: string[] = [];
    const retryOutcomes: EpicRefreshOutcome[] = [];
    const runner = makeRunner(async (req) => {
      driveCalls.push(req);
      expect(git(req.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('epic/5');
      expect(git(req.cwd, 'status', '--porcelain')).toContain('UU shared.txt');
      writeFileSync(join(req.cwd, 'shared.txt'), 'resolved\n');
      git(req.cwd, 'add', '-A');
      git(req.cwd, 'commit', '--no-edit');
    });
    git(repo, 'checkout', '--detach');

    const target = { ref: trackerRef(5), repoDir: repo, defaultBranch: 'develop' };
    const coordinator: EpicRefresh = new EpicRefresh({
      dispatchResolve: (t, detail) =>
        runner.enqueueEpicRefreshResolution({ ...t, workspaceId: 1 }, detail, (_ref, reason) => { escalations.push(reason); }, async () => {
          const outcome = await coordinator.completeTurn(t);
          retryOutcomes.push(outcome);
          return outcome;
        }),
      escalate: (_ref, reason) => { escalations.push(reason); },
    });

    await expect(coordinator.refresh(target)).resolves.toMatchObject({ status: 'resolving' });

    await waitFor(async () => retryOutcomes.length === 1);
    expect(retryOutcomes[0]).toMatchObject({ status: 'refreshed' });
    expect(escalations).toEqual([]);
    const cfg = baselineConfig();
    expect(driveCalls).toHaveLength(1);
    expect(driveCalls[0]!.harnessId).toBe(cfg.defaults.harness);
    expect(driveCalls[0]!.model).toBe(cfg.harnesses[cfg.defaults.harness]!.defaultModel);
    git(repo, 'merge-base', '--is-ancestor', 'develop', 'epic/5');
  });

  it('archives the refresh resolver prompt from config and records an epic-resolve event on the Epic Attempt', async () => {
    const workspace = await new WorkspaceService(asyncDb, settingsStore).create({ name: 'Refresh archive', workingDir: repo });
    await tasks.syncEpics(workspace.id, [{ ref: trackerRef(5), kind: 'epic' }]);
    const attempts = new AttemptStore(asyncDb);
    const attempt = await attempts.createForEpic({ workspaceId: workspace.id, epicRef: trackerRef(5) });
    const config = baselineConfig();
    config.merge.epicRefreshPrompt = 'CUSTOM refresh {branch} <- {defaultBranch}: {detail}';
    const archive = new TaskArchive({ dataDir: join(dir, 'data'), ensureArchiveId: async () => 'unused', workspaceName: async () => workspace.name });
    const driven: string[] = [];
    const runner = new Runner(tasks, asyncDb, () => config, {
      ...executionPlumbing(),
      archive,
      worktreesDir: join(dir, 'worktrees'),
      criticDrive: {
        run: async (req) => {
          driven.push(req.prompt);
          writeFileSync(join(req.cwd, 'shared.txt'), 'resolved\n');
          git(req.cwd, 'add', '-A');
          git(req.cwd, 'commit', '--no-edit');
          return { output: 'done', permissionRequests: [] };
        },
      },
    });
    git(repo, 'checkout', '--detach');
    let retried = false;
    await runner.enqueueEpicRefreshResolution(
      { ref: trackerRef(5), workspaceId: workspace.id, repoDir: repo, defaultBranch: 'develop' },
      'both changed shared.txt',
      () => {},
      async () => { retried = true; },
    );
    await waitFor(async () => retried);

    expect(driven).toHaveLength(1);
    expect(driven[0]).toMatch(/^CUSTOM refresh epic\/5 <- develop: /);
    const epicDir = await archive.ensureEpic(workspace.id, trackerRef(5));
    expect(readFileSync(join(epicDir, 'attempts', String(attempt.number), 'resolution', 'epic-refresh-1', 'prompt.md'), 'utf8')).toBe(driven[0]);
    expect((await attempts.listEvents(attempt.id)).map((e) => e.payload)).toContainEqual({
      event: 'epic-resolve',
      kind: 'refresh',
      locator: 'resolution/epic-refresh-1/prompt.md',
      promptIndex: 0,
    });
  });

  it('records the refresh resolver prompt in the Epic merge-event log when the Epic has no Attempt', async () => {
    const workspace = await new WorkspaceService(asyncDb, settingsStore).create({ name: 'Refresh no attempt', workingDir: repo });
    await tasks.syncEpics(workspace.id, [{ ref: trackerRef(5), kind: 'epic' }]);
    const archive = new TaskArchive({ dataDir: join(dir, 'data'), ensureArchiveId: async () => 'unused', workspaceName: async () => workspace.name });
    const driven: string[] = [];
    const runner = new Runner(tasks, asyncDb, () => baselineConfig(), {
      ...executionPlumbing(),
      archive,
      worktreesDir: join(dir, 'worktrees'),
      criticDrive: {
        run: async (req) => {
          driven.push(req.prompt);
          writeFileSync(join(req.cwd, 'shared.txt'), 'resolved\n');
          git(req.cwd, 'add', '-A');
          git(req.cwd, 'commit', '--no-edit');
          return { output: 'done', permissionRequests: [] };
        },
      },
    });
    git(repo, 'checkout', '--detach');
    let retried = false;
    await runner.enqueueEpicRefreshResolution(
      { ref: trackerRef(5), workspaceId: workspace.id, repoDir: repo, defaultBranch: 'develop' },
      'both changed shared.txt',
      () => {},
      async () => { retried = true; },
    );
    await waitFor(async () => retried);

    const step = { step: 'resolver-prompt', kind: 'refresh', attempt: 1, locator: 'resolution/epic-refresh-1/prompt.md', promptIndex: 0 };
    expect((await new EpicMergeEventStore(asyncDb).list(workspace.id, trackerRef(5))).map((e) => e.step)).toContainEqual(step);
    expect(await archive.readResolvedPrompt({ workspaceId: workspace.id, epicRef: trackerRef(5) }, 1, step.locator, 0)).toBe(driven[0]);
  });

  const refreshPromptDriven = async (name: string, override?: Parameters<WorkspaceService['update']>[1]): Promise<string> => {
    const workspaces = new WorkspaceService(asyncDb, settingsStore);
    const workspace = await workspaces.create({ name, workingDir: repo });
    await tasks.syncEpics(workspace.id, [{ ref: trackerRef(5), kind: 'epic' }]);
    if (override) await workspaces.update(workspace.id, override);
    const driven: string[] = [];
    const runner = new Runner(tasks, asyncDb, () => baselineConfig(), {
      ...executionPlumbing(),
      archive: new TaskArchive({ dataDir: join(dir, 'data'), ensureArchiveId: async () => 'unused', workspaceName: async () => workspace.name }),
      worktreesDir: join(dir, 'worktrees'),
      getWorkspace: async (id) => (id === null ? undefined : workspaces.get(id)),
      criticDrive: {
        run: async (req) => {
          driven.push(req.prompt);
          writeFileSync(join(req.cwd, 'shared.txt'), 'resolved\n');
          git(req.cwd, 'add', '-A');
          git(req.cwd, 'commit', '--no-edit');
          return { output: 'done', permissionRequests: [] };
        },
      },
    });
    git(repo, 'checkout', '--detach');
    let retried = false;
    await runner.enqueueEpicRefreshResolution(
      { ref: trackerRef(5), workspaceId: workspace.id, repoDir: repo, defaultBranch: 'develop' },
      'both changed shared.txt',
      () => {},
      async () => { retried = true; },
    );
    await waitFor(async () => retried);
    expect(driven).toHaveLength(1);
    return driven[0]!;
  };

  it('expands includes in the default Epic refresh prompt, shared with the conflict prompts', async () => {
    const prompt = await refreshPromptDriven('Refresh default');
    expect(prompt).not.toContain('${{ prompts.');
    expect(prompt).toMatch(/^## Epic integration refresh — merge conflict resolution\nMerging `develop` into the Epic integration branch `epic\/5` conflicted:\n/);
    expect(prompt).toContain(`has \`epic/5\` checked out with that merge in progress, for the repository \`${repo}\``);
    expect(prompt).toContain("keeps both `epic/5`'s and `develop`'s work");
    expect(prompt.endsWith('Then complete the merge with `git commit --no-edit`.')).toBe(true);
    expect(prompt).not.toContain('Do not run `git commit`');
  });

  it('applies the Workspace Epic refresh prompt over the global default, expanding the included conflict resolution', async () => {
    const prompt = await refreshPromptDriven('Refresh override', {
      mergeEpicRefreshPrompt: 'WS refresh {branch}: ${{ prompts.conflictResolution }}',
    });
    expect(prompt).toMatch(/^WS refresh epic\/5: This checkout \(`.+`\) has `epic\/5` checked out with that merge in progress/);
    expect(prompt).toContain("keeps both `epic/5`'s and `develop`'s work");
  });

  it('keeps the Epic checkout in place from failed verification through the resolver', async () => {
    const workspaces = new WorkspaceService(asyncDb, settingsStore);
    const workspace = await workspaces.create({ name: 'Epic attempt', workingDir: repo });
    const tickets = epicTickets();
    await readyEpicMember(workspace.id, tickets);
    const config = baselineConfig();
    config.verify.epic.preMerge.commands = [{
      id: 'cmd-exit-1',
      command: 'node',
      args: ['-e', 'process.exit(1)'],
      env: {},
      timeoutSeconds: 10,
    }];
    const worktreesDir = join(dir, 'worktrees');
    const paths: string[] = [];
    const attemptStates: string[] = [];
    config.defaults.epicWorkflow = WORKFLOW_NAME;
    const service = new TrackerEpicService(
      tasks,
      async () => [workspace],
      {
        fireAndForget: executionPlumbing().fireAndForget,
        integration: {
          getConfig: () => config,
          prompts: bundledEnginePrompts,
          mergeEpicIntegration: async () => ({ kind: 'merged', mergeOid: 'unused' }),
          commandSpawn: executionPlumbing().commandSpawn,
          workflows: engineWiring(asyncDb, epicWorkflow('false', 2, false), async (req) => {
            paths.push(req.cwd);
            expect(git(req.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('epic/5');
            expect(existsSync(req.cwd)).toBe(true);
            expect(git(repo, 'worktree', 'list')).toContain(req.cwd);
            return { output: '', permissionRequests: [] };
          }),
        },
        epicAttempts: new AttemptStore(asyncDb),
        worktreesDir,
        onEpicAttemptChanged: (attempt) => { attemptStates.push(attempt.state); },
      },
    );
    const epics = service.startWorkspace(workspace);

    await epics.reconcile(tickets, await tasks.list({ workspaceId: workspace.id }));
    await waitFor(async () => (attemptStates.includes('escalated') ? true : undefined));

    expect(paths).toEqual([join(worktreesDir, `epic-${workspace.id}-5`)]);
    expect(attemptStates).toEqual(['running', 'escalated']);
  });

  it('refuses a retry on an Epic that is not held instead of silently doing nothing', async () => {
    const workspaces = new WorkspaceService(asyncDb, settingsStore);
    const workspace = await workspaces.create({ name: 'Epic not held', workingDir: repo });
    const service = new TrackerEpicService(tasks, async () => [workspace], { fireAndForget: executionPlumbing().fireAndForget, integration: 'lifecycle-only', epicAttempts: new AttemptStore(asyncDb) });
    service.startWorkspace(workspace);
    await expect(service.retryEpic(workspace.id, trackerRef(5), 'guidance', 'fresh')).resolves.toBeNull();
  });

  it('requeues an escalated Epic with guidance and resets its resolver budget', async () => {
    const workspaces = new WorkspaceService(asyncDb, settingsStore);
    const workspace = await workspaces.create({ name: 'Epic manual resume', workingDir: repo });
    const tickets = epicTickets();
    await readyEpicMember(workspace.id, tickets);
    const config = baselineConfig();
    config.defaults.epicWorkflow = WORKFLOW_NAME;
    const prompts: string[] = [];
    const attempts = new AttemptStore(asyncDb);
    const service = new TrackerEpicService(
      tasks,
      async () => [workspace],
      {
        fireAndForget: executionPlumbing().fireAndForget,
        integration: {
          getConfig: () => config,
          prompts: bundledEnginePrompts,
          mergeEpicIntegration: async () => ({ kind: 'merged', mergeOid: 'unused' }),
          commandSpawn: executionPlumbing().commandSpawn,
          workflows: engineWiring(asyncDb, epicWorkflow('false', 2, false), async (req) => {
            prompts.push(req.prompt);
            return { output: '', permissionRequests: [] };
          }),
        },
        epicAttempts: attempts,
        worktreesDir: join(dir, 'worktrees'),
      },
    );
    const epics = service.startWorkspace(workspace);

    await epics.reconcile(tickets, await tasks.list({ workspaceId: workspace.id }));

    const escalated = await waitFor(async () => {
      const rows = await attempts.listForEpic({ workspaceId: workspace.id, epicRef: trackerRef(5) });
      const row = rows.at(-1);
      return row?.state === 'escalated' ? row : undefined;
    });
    const holdRecorded = async () => {
      const held = (await service.epicDetail(workspace.id, trackerRef(5)))?.integrate.held ?? undefined;
      // The hold is only exposed once the escalated row is visible, so an offered Retry always acts.
      if (held !== undefined) expect((await attempts.currentForEpic({ workspaceId: workspace.id, epicRef: trackerRef(5) })).state).toBe('escalated');
      return held;
    };
    await waitFor(holdRecorded);

    await expect(service.retryEpic(workspace.id, trackerRef(5), 'Keep the public API compatible.', 'fresh')).resolves.toMatchObject({ status: 'escalated' });
    const rows = await attempts.listForEpic({ workspaceId: workspace.id, epicRef: trackerRef(5) });
    expect(rows.map((row) => [row.id === escalated.id, row.state, row.feedback])).toEqual([[true, 'escalated', null], [false, 'escalated', 'Keep the public API compatible.']]);
    expect(prompts.at(-1)).toContain('Keep the public API compatible.');
  });

  it('reclaims a crashed deterministic Epic checkout before retrying verification', async () => {
    const workspaces = new WorkspaceService(asyncDb, settingsStore);
    const workspace = await workspaces.create({ name: 'Epic attempt recovery', workingDir: repo });
    const tickets = epicTickets();
    await readyEpicMember(workspace.id, tickets);
    const config = baselineConfig();
    config.defaults.epicWorkflow = WORKFLOW_NAME;
    const worktreesDir = join(dir, 'worktrees');
    const stale = join(worktreesDir, `epic-${workspace.id}-5`);
    mkdirSync(worktreesDir, { recursive: true });
    git(repo, 'worktree', 'add', stale, 'epic/5');
    const service = new TrackerEpicService(
      tasks,
      async () => [workspace],
      {
        fireAndForget: executionPlumbing().fireAndForget,
        integration: {
          getConfig: () => config,
          prompts: bundledEnginePrompts,
          mergeEpicIntegration: async () => ({ kind: 'merged', mergeOid: 'unused' }),
          commandSpawn: executionPlumbing().commandSpawn,
          workflows: engineWiring(asyncDb, epicWorkflow('true', 2, false), async () => ({ output: '', permissionRequests: [] })),
        },
        epicAttempts: new AttemptStore(asyncDb),
        worktreesDir,
      },
    );
    const epics = service.startWorkspace(workspace);

    await epics.reconcile(tickets, await tasks.list({ workspaceId: workspace.id }));
    await waitFor(async () => ((await tasks.epicState(workspace.id, trackerRef(5))) === 'integrated' ? true : undefined));

    expect(existsSync(stale)).toBe(false);
    expect(git(repo, 'worktree', 'list')).not.toContain(stale);
  });

  describe('integration waits for the corrective turn (#1073)', () => {
    const FEEDBACK = 'Keep the public API compatible.';
    const resolveConflict = (cwd: string): void => {
      writeFileSync(join(cwd, 'shared.txt'), 'resolved\n');
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '--no-edit');
    };

    async function epicInRefresh(options: { verify?: string } = {}) {
      const workspace = await new WorkspaceService(asyncDb, settingsStore).create({ name: 'Epic refresh wait', workingDir: repo });
      const tickets = epicTickets();
      await tasks.syncEpics(workspace.id, [{ ref: trackerRef(5), kind: 'epic' }]);
      await readyEpicMember(workspace.id, tickets);
      const config = baselineConfig();
      config.defaults.epicWorkflow = WORKFLOW_NAME;
      const turns: CriticDriveRequest[] = [];
      const finishTurn: Array<(act?: (cwd: string) => void) => void> = [];
      const runner = makeRunner(async (req) => {
        if (!req.cwd.includes('epic-refresh-')) return;
        turns.push(req);
        const act = await new Promise<((cwd: string) => void) | undefined>((resolve) => { finishTurn.push(resolve); });
        act?.(req.cwd);
      });
      const attempts = new AttemptStore(asyncDb);
      const background = new Set<Promise<unknown>>();
      const escalations: string[] = [];
      const changed: TrackerRef[] = [];
      const service = new TrackerEpicService(tasks, async () => [workspace], {
        fireAndForget: (work) => {
          const running = Promise.resolve(work()).finally(() => background.delete(running));
          background.add(running);
        },
        integration: {
          getConfig: () => config,
          prompts: bundledEnginePrompts,
          mergeEpicIntegration: (input) => runner.mergeEpicIntegration(input),
          commandSpawn: executionPlumbing().commandSpawn,
          workflows: engineWiring(asyncDb, epicWorkflow(options.verify ?? 'true', 1, false), async () => ({ output: '', permissionRequests: [] })),
        },
        dispatchRefreshResolution: (...args) => runner.enqueueEpicRefreshResolution(...args),
        epicAttempts: attempts,
        epicMergeEvents: new EpicMergeEventStore(asyncDb),
        worktreesDir: join(dir, 'worktrees'),
        onEpicMergeStep: ({ epicRef }) => { changed.push(epicRef); },
        onError: (message) => { if (message.includes('integrate escalated')) escalations.push(message); },
      });
      let epics = service.startWorkspace(workspace);
      const detail = async () => (await service.epicDetail(workspace.id, trackerRef(5)))!;
      return {
        workspace, service, turns, escalations, changed, detail,
        restartWorkspace: () => { service.stopWorkspace(workspace.id); epics = service.startWorkspace(workspace); },
        attempts: () => attempts.listForEpic({ workspaceId: workspace.id, epicRef: trackerRef(5) }),
        reconcile: async () => {
          await epics.reconcile(tickets, await tasks.list({ workspaceId: workspace.id }));
          while (background.size > 0) await Promise.all(background);
        },
        turnStarted: (count = 1) => waitFor(async () => finishTurn.length === count),
        finishTurn: async (act?: (cwd: string) => void) => {
          finishTurn.at(-1)!(act);
          await waitFor(async () => (await detail()).integrate.resolving === null);
        },
      };
    }

    const refreshWorktrees = (dir: string): string[] => git(dir, 'worktree', 'list').split('\n').filter((line) => line.includes('/worktrees/epic-refresh-'));

    it('waits without an Attempt, a hold or an escalation, then integrates on a later poll', async () => {
      const epic = await epicInRefresh();

      await epic.reconcile();
      await epic.turnStarted();
      await epic.reconcile();

      expect((await epic.detail()).integrate).toEqual({
        inFlight: false, held: null, phase: null,
        resolving: 'Conflict resolution in progress: an agent is merging develop into epic/5. Integration waits until it finishes.',
      });
      expect(await epic.attempts()).toEqual([]);
      expect(epic.escalations).toEqual([]);
      expect(epic.changed).toEqual(['5']);

      await epic.finishTurn(resolveConflict);
      expect(epic.changed.length).toBeGreaterThan(1);
      await epic.reconcile();

      expect((await epic.detail()).state).toBe('integrated');
      expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe('resolved\n');
      expect(epic.turns).toHaveLength(1);
      expect(epic.escalations).toEqual([]);
      expect(refreshWorktrees(repo)).toEqual([]);
    });

    it('waits for a corrective turn in a Child Repo', async () => {
      git(repo, 'branch', '-f', 'epic/5', 'develop');
      writeFileSync(join(repo, '.git', 'info', 'exclude'), '/services/\n');
      const child = join(repo, 'services', 'api');
      execFileSync('git', ['init', '-q', '-b', 'main', child]);
      git(child, 'config', 'user.name', 'Test');
      git(child, 'config', 'user.email', 'test@example.com');
      const commit = (content: string): void => {
        writeFileSync(join(child, 'shared.txt'), content);
        git(child, 'add', '-A');
        git(child, 'commit', '-qm', content);
      };
      commit('base\n');
      git(child, 'switch', '-qc', 'epic/5');
      commit('epic\n');
      git(child, 'switch', '-q', 'main');
      commit('main\n');
      const epic = await epicInRefresh();

      await epic.reconcile();
      await epic.turnStarted();
      await epic.reconcile();

      expect((await epic.detail()).integrate).toMatchObject({ held: null, resolving: expect.stringContaining('merging main into epic/5 in Child Repo services/api.') });
      expect(await epic.attempts()).toEqual([]);
      expect(epic.escalations).toEqual([]);

      await epic.finishTurn(resolveConflict);
      await epic.reconcile();

      expect((await epic.detail()).state).toBe('integrated');
      expect(readFileSync(join(child, 'shared.txt'), 'utf8')).toBe('resolved\n');
      expect(refreshWorktrees(child)).toEqual([]);
    });

    it('keeps the guidance of a retry made during the corrective turn for the next Epic Attempt', async () => {
      git(repo, 'branch', '-f', 'develop-later', 'develop');
      git(repo, 'reset', '-q', '--hard', 'HEAD~1');
      const epic = await epicInRefresh({ verify: 'grep -q resolved shared.txt' });
      await epic.reconcile();
      expect((await epic.detail()).integrate.held).not.toBeNull();
      git(repo, 'merge', '-q', '--ff-only', 'develop-later');
      await epic.reconcile();
      await epic.turnStarted();

      await expect(epic.service.retryEpic(epic.workspace.id, trackerRef(5), FEEDBACK, 'fresh')).resolves.toEqual({
        status: 'waiting', reason: expect.stringContaining('Conflict resolution in progress'),
      });
      await epic.reconcile();
      expect(await epic.attempts()).toHaveLength(1);
      expect((await epic.detail()).integrate.held).toBeNull();

      await epic.finishTurn(resolveConflict);
      await epic.reconcile();

      expect((await epic.attempts()).map(({ state, feedback }) => [state, feedback])).toEqual([['escalated', null], ['passed', FEEDBACK]]);
      expect((await epic.detail()).state).toBe('integrated');
    });

    it('escalates with the conflict once the turn leaves it unresolved', async () => {
      const epic = await epicInRefresh();
      await epic.reconcile();
      await epic.turnStarted();

      await epic.finishTurn();
      await epic.reconcile();

      const [attempt] = await epic.attempts();
      expect(attempt).toMatchObject({ state: 'escalated', detail: expect.stringMatching(/conflict/i) });
      expect((await epic.detail()).integrate).toMatchObject({ held: expect.any(String), resolving: null });
      expect(epic.escalations).toEqual([expect.stringMatching(/conflict/i)]);
    });

    it('still waits after a settings change restarts the Workspace mid-turn', async () => {
      const epic = await epicInRefresh();
      await epic.reconcile();
      await epic.turnStarted();

      epic.restartWorkspace();
      await epic.reconcile();

      expect((await epic.detail()).integrate).toMatchObject({ held: null, resolving: expect.any(String) });
      expect(await epic.attempts()).toEqual([]);
      await epic.finishTurn(resolveConflict);
      await epic.reconcile();
      expect((await epic.detail()).state).toBe('integrated');
    });
  });
});

describe('epic refresh worktree sweep', () => {
  const tmpDirs: string[] = [];

  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

  function makeFixture(): { repo: string; worktreesDir: string } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'harmonic-refresh-sweep-')));
    tmpDirs.push(root);
    const repo = join(root, 'repo');
    const worktreesDir = join(root, 'worktrees');
    mkdirSync(repo);
    mkdirSync(worktreesDir);
    git(repo, 'init', '-b', 'develop');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(repo, 'shared.txt'), 'base\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'init');
    git(repo, 'branch', 'epic/5');
    git(repo, 'branch', 'epic/6');
    git(repo, 'checkout', 'epic/5');
    writeFileSync(join(repo, 'shared.txt'), 'epic side\n');
    git(repo, 'commit', '-am', 'epic side');
    git(repo, 'checkout', 'develop');
    writeFileSync(join(repo, 'shared.txt'), 'develop side\n');
    git(repo, 'commit', '-am', 'develop side');
    git(repo, 'checkout', '--detach');
    return { repo, worktreesDir };
  }

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  describe('sweepOrphanedEpicRefreshWorktrees', () => {
    it('removes an epic-refresh worktree left with an in-progress merge and prunes its registration', async () => {
      const { repo, worktreesDir } = makeFixture();
      const orphan = epicRefreshWorktreePath(worktreesDir, { ref: trackerRef(5), repoDir: repo });
      git(repo, 'worktree', 'add', orphan, 'epic/5');
      expect(() => git(orphan, 'merge', 'develop')).toThrow();
      expect(git(orphan, 'status', '--porcelain')).toContain('UU shared.txt');

      await expect(sweepOrphanedEpicRefreshWorktrees(repo, worktreesDir)).resolves.toEqual([orphan]);

      expect(existsSync(orphan)).toBe(false);
      expect(git(repo, 'worktree', 'list').split('\n').filter(Boolean)).toHaveLength(1);
      expect(git(repo, 'branch', '--list', 'epic/5')).toContain('epic/5');
    });

    it('leaves task worktrees and epic-refresh-named worktrees outside the managed directory alone', async () => {
      const { repo, worktreesDir } = makeFixture();
      const task = join(worktreesDir, 'task-12');
      const foreign = join(realpathSync(tmpdir()), `epic-refresh-foreign-${process.pid}`);
      tmpDirs.push(foreign);
      git(repo, 'worktree', 'add', task, 'epic/6');
      git(repo, 'worktree', 'add', '--detach', foreign, 'develop');

      await expect(sweepOrphanedEpicRefreshWorktrees(repo, worktreesDir)).resolves.toEqual([]);

      expect(existsSync(task)).toBe(true);
      expect(existsSync(foreign)).toBe(true);
    });
  });
});
