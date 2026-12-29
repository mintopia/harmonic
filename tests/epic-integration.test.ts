import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAsyncDb, type AsyncDbHandle } from '../src/db/async.js';
import { workspaces } from '../src/db/schema.js';
import { baselineConfig } from '../src/config.js';
import { TaskService } from '../src/domain/tasks.js';
import { WorkspaceService } from '../src/domain/workspaces.js';
import { EpicMergeEventStore } from '../src/domain/epic-merge-events.js';
import { mirrorScan } from '../src/tracker/mirror.js';
import { TrackerEpicService } from '../src/tracker/epic-service.js';
import { EPIC_LABEL, type Ticket, trackerRef, type TrackerRef } from '../src/tracker/adapter.js';
import {
  EpicLifecycle,
  EpicRefresh,
  integrationBranchName,
  parseIntegrationBranch,
  reduceMemberState,
  type EpicGit,
  type EpicIntegrateTrigger,
  type EpicRefreshTrigger,
} from '../src/execution/epic-coordinator.js';
import { Git } from '../src/execution/git.js';
import { logger } from '../src/logger.js';
import { withRepoLock } from '../src/execution/repo-lock.js';
import type { MemberMergeState } from '../src/domain/epic-integrate-decision.js';
import type { EpicRefreshOutcome } from '../src/execution/epic-coordinator.js';
import type { SettingsStore } from '../src/server/settings-store.js';
import { executionPlumbing, allWorkspaces, makeSettingsStore, seedWorkspace } from './helpers.js';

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

class FakeGit implements Pick<EpicGit, 'symbolicBranch' | 'branchExists' | 'revParse' | 'createBranch' | 'deleteBranch' | 'branchCheckedOutAt' | 'isAncestor' | 'taskMergeCommit'> {
  readonly branches: Set<string>;
  readonly created: string[] = [];
  readonly deleted: string[] = [];
  readonly deleteDirs: string[] = [];
  readonly checkedOut = new Set<string>();
  readonly contained = new Set<string>();
  readonly current = new Set<string>();
  symbolicBranchCalls = 0;
  constructor(
    existing: string[] = [],
    private readonly defaultBranch: string | null = 'develop',
  ) {
    this.branches = new Set(existing);
    for (const branch of existing) {
      this.contained.add(branch);
      this.current.add(branch);
    }
  }
  async symbolicBranch(): Promise<string | null> {
    this.symbolicBranchCalls++;
    return this.defaultBranch;
  }
  async branchExists(_dir: string, name: string): Promise<boolean> {
    return this.branches.has(name);
  }
  async taskMergeCommit(): Promise<string | null> {
    return null;
  }
  async revParse(): Promise<string> {
    return 'base-oid';
  }
  async createBranch(_dir: string, name: string, _startPoint: string): Promise<unknown> {
    if (this.branches.has(name)) throw new Error(`branch ${name} already exists`);
    this.branches.add(name);
    this.created.push(name);
    return undefined;
  }
  async deleteBranch(dir: string, name: string): Promise<unknown> {
    this.branches.delete(name);
    this.deleted.push(name);
    this.deleteDirs.push(dir);
    return undefined;
  }
  async branchCheckedOutAt(_dir: string, branch: string): Promise<string | null> {
    return this.checkedOut.has(branch) ? '/worktree/active' : null;
  }
  async isAncestor(_dir: string, baseBranch: string, branch: string): Promise<boolean> {
    return branch.startsWith('epic/') ? this.contained.has(branch) : this.current.has(baseBranch);
  }
}

class FakeRefresh implements EpicRefreshTrigger {
  readonly calls: TrackerRef[] = [];
  async refresh(target: { ref: TrackerRef; repoDir: string; defaultBranch: string }): Promise<EpicRefreshOutcome> {
    this.calls.push(target.ref);
    return { status: 'refreshed' as const, oid: 'deadbeef' };
  }
}

const { fireAndForget } = executionPlumbing();

describe('integrationBranchName', () => {
  it('names an Epic integration branch epic/<ref>', () => {
    expect(integrationBranchName(trackerRef(42))).toBe('epic/42');
  });
});

describe('parseIntegrationBranch (issue #163)', () => {
  it('recovers the Epic ref from an integration branch name — the exact inverse of integrationBranchName', () => {
    expect(parseIntegrationBranch(integrationBranchName(trackerRef(42)))).toBe('42');
    expect(parseIntegrationBranch('epic/42')).toBe('42');
    expect(parseIntegrationBranch('epic/0')).toBe('0');
    expect(parseIntegrationBranch('epic/1000000')).toBe('1000000');
    expect(parseIntegrationBranch('epic/x')).toBe('x');
    expect(parseIntegrationBranch('epic/PROJ-185')).toBe('PROJ-185');
    expect(parseIntegrationBranch('epic/milestone-3')).toBe('milestone-3');
  });

  it('rejects anything that is not exactly epic/<non-empty ref>', () => {
    expect(parseIntegrationBranch('main')).toBeNull();
    expect(parseIntegrationBranch('epic/')).toBeNull();
    expect(parseIntegrationBranch('feature/epic/1')).toBeNull();
    expect(parseIntegrationBranch('Epic/1')).toBeNull();
    expect(parseIntegrationBranch('epic/foo/bar')).toBeNull();
    expect(parseIntegrationBranch('epic/..')).toBeNull();
    expect(parseIntegrationBranch('epic/.')).toBeNull();
    expect(parseIntegrationBranch('epic/a b')).toBeNull();
  });

  it('treats null/undefined/empty as "not an integration branch", never throwing', () => {
    expect(parseIntegrationBranch(null)).toBeNull();
    expect(parseIntegrationBranch(undefined)).toBeNull();
    expect(parseIntegrationBranch('')).toBeNull();
  });
});

describe('EpicLifecycle.reconcile (issue #159)', () => {
  let dir: string;
  let asyncDb: AsyncDbHandle;
  let settingsStore: SettingsStore;
  let tasks: TaskService;
  let wsId: number;
  const mscan = (tickets: Ticket[]) => mirrorScan(tasks, tickets, wsId);
  const baseOf = async (ref: TrackerRef) => (await tasks.list()).find((t) => t.trackerRef === ref)?.baseBranch;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'harmonic-epic-'));
    asyncDb = await openAsyncDb(dir);
    await seedWorkspace(asyncDb);
    settingsStore = await makeSettingsStore(dir);
    tasks = new TaskService(asyncDb, () => baselineConfig(), allWorkspaces(asyncDb, settingsStore));
    wsId = (await allWorkspaces(asyncDb, settingsStore)())[0]!.id;
    await new WorkspaceService(asyncDb, settingsStore).update(wsId, { isolationMode: 'worktree' });
  });
  afterEach(async () => {
    await asyncDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const epicTickets = (): Ticket[] => [
    ticket({ ref: trackerRef(10), title: 'Epic' }),
    ticket({ ref: trackerRef(11), parent: trackerRef(10), labels: ['ready-for-agent'] }),
    ticket({ ref: trackerRef(12), parent: trackerRef(10), labels: ['ready-for-agent'] }),
  ];

  it('creates one integration branch cut from the default branch and points ready members at it', async () => {
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);
    const git = new FakeGit([], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, mirrored);

    expect(git.created).toEqual(['epic/10']);
    expect(await baseOf(trackerRef(11))).toBe('epic/10');
    expect(await baseOf(trackerRef(12))).toBe('epic/10');
    expect((await tasks.list()).some((t) => t.trackerRef === trackerRef(10))).toBe(false);
  });

  it('cuts an epic/<ref> branch for every kind — map, spec, and plain (ADR-0018, #438)', async () => {
    const tickets = [
      ticket({ ref: trackerRef(10), title: 'Spec', labels: [EPIC_LABEL], body: '## What to build\n\nspec' }),
      ticket({ ref: trackerRef(11), parent: trackerRef(10), labels: ['ready-for-agent'] }),
      ticket({ ref: trackerRef(20), title: 'Map', isMap: true, labels: ['wayfinder:map'] }),
      ticket({ ref: trackerRef(21), parent: trackerRef(20), labels: ['ready-for-agent'] }),
      ticket({ ref: trackerRef(30), title: 'Plain' }),
      ticket({ ref: trackerRef(31), parent: trackerRef(30), labels: ['ready-for-agent'] }),
    ];
    const git = new FakeGit([], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, await mscan(tickets));

    expect([...git.created].sort()).toEqual(['epic/10', 'epic/20', 'epic/30']);
  });

  it('is idempotent across polls: reuses the existing branch, never re-creates', async () => {
    const tickets = epicTickets();
    const git = new FakeGit([], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, await mscan(tickets));
    await coord.reconcile(tickets, await mscan(tickets));

    expect(git.created).toEqual(['epic/10']);
    expect(await baseOf(trackerRef(11))).toBe('epic/10');
  });

  it('creates no branch and sets no base branch when no Epic is derivable', async () => {
    const flat = [ticket({ ref: trackerRef(99), parent: null, labels: ['ready-for-agent'] })];
    const git = new FakeGit([], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(flat, await mscan(flat));

    expect(git.created).toEqual([]);
    expect(git.symbolicBranchCalls).toBe(0);
    expect(await baseOf(trackerRef(99))).toBeNull();
  });

  it('retargets only the ready frontier, not blocked members', async () => {
    const tickets = [
      ticket({ ref: trackerRef(10), title: 'Epic' }),
      ticket({ ref: trackerRef(11), parent: trackerRef(10), labels: ['ready-for-agent'] }),
      ticket({
        ref: trackerRef(12),
        parent: trackerRef(10),
        labels: ['ready-for-agent'],
        blockedBy: [{ ref: trackerRef(11), title: 'member 11', state: 'open' }],
      }),
    ];
    const git = new FakeGit([], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, await mscan(tickets));

    expect(git.created).toEqual(['epic/10']);
    expect(await baseOf(trackerRef(11))).toBe('epic/10');
    expect(await baseOf(trackerRef(12))).toBeNull();
  });

  it('never overwrites the base branch of an already-spawned (running) member', async () => {
    const tickets = epicTickets();
    await mscan(tickets);
    const m11 = (await tasks.list()).find((t) => t.trackerRef === trackerRef(11))!;
    await tasks.setState(m11.id, 'working');
    const mirrored = await tasks.list();
    const git = new FakeGit([], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, mirrored);

    expect(git.created).toEqual(['epic/10']);
    expect(await baseOf(trackerRef(11))).toBeNull();
    expect(await baseOf(trackerRef(12))).toBe('epic/10');
  });

  it('cuts the branch and assigns it to a human-only ready member so Run now can spawn it', async () => {
    const tickets = [
      ticket({ ref: trackerRef(10), title: 'Epic' }),
      ticket({ ref: trackerRef(11), parent: trackerRef(10), labels: [] }),
    ];
    const mirrored = await mscan(tickets);
    const git = new FakeGit([], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, mirrored);

    expect(git.created).toEqual(['epic/10']);
    expect(await baseOf(trackerRef(11))).toBe('epic/10');
    const member = (await tasks.list()).find((t) => t.trackerRef === trackerRef(11))!;
    expect(await coord.memberBaseNotReady(member)).toBe('ready');
  });

  it('creates no branch for an Epic with an empty ready frontier', async () => {
    const tickets = [
      ticket({ ref: trackerRef(10), title: 'Epic' }),
      ticket({ ref: trackerRef(11), parent: trackerRef(10), state: 'closed', closedAt: '2026-08-08T00:00:00Z' }),
    ];
    const git = new FakeGit([], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, await mscan(tickets));

    expect(git.created).toEqual([]);
    expect(git.symbolicBranchCalls).toBe(0);
  });

  it('gives each Epic its own integration branch', async () => {
    const tickets = [
      ticket({ ref: trackerRef(10), title: 'Epic A' }),
      ticket({ ref: trackerRef(11), parent: trackerRef(10), labels: ['ready-for-agent'] }),
      ticket({ ref: trackerRef(20), title: 'Epic B' }),
      ticket({ ref: trackerRef(21), parent: trackerRef(20), labels: ['ready-for-agent'] }),
    ];
    const git = new FakeGit([], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, await mscan(tickets));

    expect(git.created.sort()).toEqual(['epic/10', 'epic/20']);
    expect(await baseOf(trackerRef(11))).toBe('epic/10');
    expect(await baseOf(trackerRef(21))).toBe('epic/20');
  });

  it('defers (no branch, members stay gated) when HEAD is detached', async () => {
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);
    const git = new FakeGit([], null);
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, mirrored);

    expect(git.created).toEqual([]);
    expect(await baseOf(trackerRef(11))).toBeNull();
    const m11 = (await tasks.list()).find((t) => t.trackerRef === trackerRef(11))!;
    expect(coord.awaitsBase(m11)).toBe(true);
  });

  it('awaitsBase gates only base-pending ready Epic members', async () => {
    const tickets = [
      ...epicTickets(),
      ticket({ ref: trackerRef(99), parent: null, labels: ['ready-for-agent'] }),
    ];
    const mirrored = await mscan(tickets);
    const git = new FakeGit([], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, mirrored);

    const m11 = (await tasks.list()).find((t) => t.trackerRef === trackerRef(11))!;
    const nonMember = (await tasks.list()).find((t) => t.trackerRef === trackerRef(99))!;
    const native = await tasks.create({ prompt: 'native task' });
    expect(m11.baseBranch).toBe('epic/10');
    expect(coord.awaitsBase(m11)).toBe(false);
    expect(coord.awaitsBase(nonMember)).toBe(false);
    expect(coord.awaitsBase(native)).toBe(false);
  });

  it('memberBaseNotReady tracks git branch existence, open when epic/<ref> exists, gated when it is gone — and a detached HEAD does not gate an existing branch (#231)', async () => {
    const tickets = [
      ...epicTickets(),
      ticket({ ref: trackerRef(99), parent: null, labels: ['ready-for-agent'] }),
    ];
    const git = new FakeGit([], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, await mscan(tickets));

    const m11 = async () => (await tasks.list()).find((t) => t.trackerRef === trackerRef(11))!;
    const nonMember = (await tasks.list()).find((t) => t.trackerRef === trackerRef(99))!;
    const native = await tasks.create({ prompt: 'native task' });
    expect((await m11()).baseBranch).toBe('epic/10');
    expect(await coord.memberBaseNotReady(await m11())).toBe('ready');
    expect(await coord.memberBaseNotReady(nonMember)).toBe('ready');
    expect(await coord.memberBaseNotReady(native)).toBe('ready');

    const detached = new FakeGit(['epic/10'], null);
    const coordDetached = new EpicLifecycle(tasks, dir, fireAndForget, detached);
    await coordDetached.reconcile(tickets, await mscan(tickets));
    expect(await coordDetached.memberBaseNotReady(await m11())).toBe('ready');

    const gone = new EpicLifecycle(tasks, dir, fireAndForget, new FakeGit([], 'develop'));
    expect(await gone.memberBaseNotReady(await m11())).toBe('missing');
  });

  it('memberBaseNotReady reports stale only for a worktree Member whose Epic is Epic-blocked and whose integration branch is behind base', async () => {
    const tickets = [
      ticket({ ref: trackerRef(10), title: 'Epic', blockedBy: [{ ref: trackerRef(20), title: 'Blocker Epic', state: 'open' }] }),
      ticket({ ref: trackerRef(11), parent: trackerRef(10), labels: ['ready-for-agent'] }),
      ticket({ ref: trackerRef(12), parent: trackerRef(10), labels: ['ready-for-agent'] }),
      ticket({ ref: trackerRef(20), title: 'Blocker Epic' }),
      ticket({ ref: trackerRef(21), parent: trackerRef(20), labels: ['ready-for-agent'] }),
    ];
    const git = new FakeGit(['epic/10', 'epic/20'], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);
    await mscan(tickets);
    const member = async (ref: number) => (await tasks.list()).find((t) => t.trackerRef === trackerRef(ref))!;
    await tasks.setBaseBranch((await member(11)).id, 'epic/10');
    await tasks.setBaseBranch((await member(21)).id, 'epic/20');
    git.current.delete('epic/10');
    git.current.delete('epic/20');

    expect(await coord.memberBaseNotReady(await member(11))).toBe('stale');
    expect(await coord.memberBaseNotReady(await member(21))).toBe('ready');
    expect(await coord.memberBaseNotReady(await member(11))).toBe('stale');
    expect(git.symbolicBranchCalls).toBe(1);

    git.current.add('epic/10');
    const refreshed = new EpicLifecycle(tasks, dir, fireAndForget, git);
    expect(await refreshed.memberBaseNotReady(await member(11))).toBe('ready');

    git.current.delete('epic/10');
    const direct = { ...(await member(11)), isolationMode: 'direct' as const };
    expect(await new EpicLifecycle(tasks, dir, fireAndForget, git).memberBaseNotReady(direct)).toBe('ready');

    await tasks.setBaseBranch((await member(12)).id, 'epic/10');
    const detached = new EpicLifecycle(tasks, dir, fireAndForget, new FakeGit(['epic/10'], null));
    expect(await detached.memberBaseNotReady(await member(12))).toBe('ready');
  });

  it('never consults git for the currency of a Member whose Epic has no Epic blocker', async () => {
    const tickets = [
      ticket({ ref: trackerRef(10), title: 'Epic' }),
      ticket({ ref: trackerRef(11), parent: trackerRef(10), labels: ['ready-for-agent'] }),
      ticket({ ref: trackerRef(12), parent: trackerRef(10), labels: ['ready-for-agent'] }),
    ];
    const git = new FakeGit(['epic/10'], 'develop');
    git.current.delete('epic/10');
    await mscan(tickets);
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);
    const member = async (ref: number) => (await tasks.list()).find((t) => t.trackerRef === trackerRef(ref))!;
    await tasks.setBaseBranch((await member(11)).id, 'epic/10');

    expect(await coord.memberBaseNotReady(await member(11))).toBe('ready');
    expect(git.symbolicBranchCalls).toBe(0);
  });

  it('gates a recognised Epic member under an existing integration branch, even before any reconcile publishes the ready frontier (#334/#332)', async () => {
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);
    const m11 = mirrored.find((t) => t.trackerRef === trackerRef(11))!;
    expect(m11.mapRef).toBe('10');
    expect(m11.baseBranch).toBeNull();

    const coord = new EpicLifecycle(tasks, dir, fireAndForget, new FakeGit(['epic/10'], 'develop'));
    expect(coord.awaitsBase(m11)).toBe(false);
    expect(await coord.memberBaseNotReady(m11)).toBe('missing');
  });

  it('gates a leaf-Epic member before its integration branch is even cut, but never a spine parent’s child (pre-cut race, #334)', async () => {
    const spine = [
      ticket({ ref: trackerRef(1), title: 'Spine', isMap: true }),
      ticket({ ref: trackerRef(10), title: 'Leaf Epic', parent: trackerRef(1) }),
      ticket({ ref: trackerRef(11), parent: trackerRef(10), labels: ['ready-for-agent'] }),
      ticket({ ref: trackerRef(5), parent: trackerRef(1), labels: ['ready-for-agent'] }),
    ];
    const mirrored = await mscan(spine);
    const m11 = mirrored.find((t) => t.trackerRef === trackerRef(11))!;
    const m5 = mirrored.find((t) => t.trackerRef === trackerRef(5))!;
    expect(m11.mapRef).toBe('10');
    expect(m5.mapRef).toBe('1');

    const coord = new EpicLifecycle(tasks, dir, fireAndForget, new FakeGit([], 'develop'));
    expect(coord.awaitsBase(m11)).toBe(false);
    expect(await coord.memberBaseNotReady(m11)).toBe('missing');
    expect(await coord.memberBaseNotReady(m5)).toBe('ready');
  });

  it('a continuation/retry never regresses an Epic member to develop: a base flipped to develop/null re-gates on membership (#334/#330-331)', async () => {
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, new FakeGit([], 'develop'));
    await coord.reconcile(tickets, mirrored);

    const m11Id = mirrored.find((t) => t.trackerRef === trackerRef(11))!.id;
    expect((await tasks.get(m11Id)).baseBranch).toBe('epic/10');
    expect(await coord.memberBaseNotReady(await tasks.get(m11Id))).toBe('ready');

    const retryCoord = new EpicLifecycle(tasks, dir, fireAndForget, new FakeGit(['epic/10'], 'develop'));
    for (const regressed of ['develop', null] as const) {
      await tasks.setBaseBranch(m11Id, regressed);
      const task = await tasks.get(m11Id);
      expect(retryCoord.awaitsBase(task)).toBe(false);
      expect(await retryCoord.memberBaseNotReady(task)).toBe('missing');
    }
  });

  it('a member whose epic branch exists is spawnable even when the ready frontier is empty; a missing branch is deferred (#231)', async () => {
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);
    const m11Id = mirrored.find((t) => t.trackerRef === trackerRef(11))!.id;
    await tasks.setBaseBranch(m11Id, 'epic/10');
    const present = new EpicLifecycle(tasks, dir, fireAndForget, new FakeGit(['epic/10'], 'develop'));
    expect(await present.memberBaseNotReady(await tasks.get(m11Id))).toBe('ready');

    const missing = new EpicLifecycle(tasks, dir, fireAndForget, new FakeGit([], 'develop'));
    expect(await missing.memberBaseNotReady(await tasks.get(m11Id))).toBe('missing');
  });

  it('level-triggered currency: a poll refreshes a behind epic/<ref> (develop advanced by a non-merge path) and skips a current one', async () => {
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);
    const git = new FakeGit(['epic/10'], 'develop');
    git.current.delete('epic/10');
    const refresh = new FakeRefresh();
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);
    coord.attachRefreshTrigger(refresh);

    await coord.reconcile(tickets, mirrored);
    expect(refresh.calls).toEqual(['10']);

    git.current.add('epic/10');
    refresh.calls.length = 0;
    await coord.reconcile(tickets, await mscan(tickets));
    expect(refresh.calls).toEqual([]);
  });

  it('logs an in-flight or backing-off refresh at debug and every other behind outcome at warn', async () => {
    const tickets = epicTickets();
    const git = new FakeGit(['epic/10'], 'develop');
    git.current.delete('epic/10');
    const outcomes: EpicRefreshOutcome[] = [
      { status: 'resolving', detail: 'turn in flight' },
      { status: 'backing-off', reason: 'after an escalated refresh against this base' },
      { status: 'escalated', reason: 'boom' },
      { status: 'deferred', reason: 'target advanced' },
    ];
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    try {
      const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);
      coord.attachRefreshTrigger({ refresh: async () => outcomes.shift()! });

      for (let i = 0; i < 4; i++) await coord.reconcile(tickets, await mscan(tickets));

      expect(debug.mock.calls.map(([m]) => m)).toEqual([
        expect.stringContaining('resolving'),
        expect.stringContaining('backing-off'),
      ]);
      expect(warn.mock.calls.map(([m]) => m)).toEqual([
        expect.stringContaining('escalated'),
        expect.stringContaining('deferred'),
      ]);
    } finally {
      warn.mockRestore();
      debug.mockRestore();
    }
  });

  it('refreshes a behind epic even with an empty ready frontier (currency is not gated by the ready-frontier early return)', async () => {
    const tickets = [
      ticket({ ref: trackerRef(10), title: 'Epic' }),
      ticket({ ref: trackerRef(11), parent: trackerRef(10), state: 'closed', closedAt: '2026-08-08T00:00:00Z' }),
    ];
    const git = new FakeGit(['epic/10'], 'develop');
    git.current.delete('epic/10');
    const refresh = new FakeRefresh();
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);
    coord.attachRefreshTrigger(refresh);

    await coord.reconcile(tickets, await mscan(tickets));
    expect(refresh.calls).toEqual(['10']);
  });

  it('never refreshes an epic whose integration branch does not exist, and skips currency on a detached HEAD', async () => {
    const tickets = epicTickets();
    const noBranch = new FakeGit([], 'develop');
    const r1 = new FakeRefresh();
    const c1 = new EpicLifecycle(tasks, dir, fireAndForget, noBranch);
    c1.attachRefreshTrigger(r1);
    await c1.reconcile(tickets, await mscan(tickets));
    expect(r1.calls).toEqual([]);

    const detached = new FakeGit(['epic/10'], null);
    detached.current.delete('epic/10');
    const r2 = new FakeRefresh();
    const c2 = new EpicLifecycle(tasks, dir, fireAndForget, detached);
    c2.attachRefreshTrigger(r2);
    await c2.reconcile(tickets, await mscan(tickets));
    expect(r2.calls).toEqual([]);
  });
});

describe('EpicLifecycle integration-branch cut visibility (git-visibility)', () => {
  let dir: string;
  let repo: string;
  let asyncDb: AsyncDbHandle;
  let settingsStore: SettingsStore;
  let tasks: TaskService;
  let wsId: number;
  const mscan = (tickets: Ticket[]) => mirrorScan(tasks, tickets, wsId);

  const rawGit = (rd: string, ...args: string[]) => execFileSync('git', ['-C', rd, ...args], { encoding: 'utf8' }).trim();

  function makeRepo(defaultBranch = 'develop'): string {
    const d = mkdtempSync(join(tmpdir(), 'harmonic-epic-branch-event-repo-'));
    execFileSync('git', ['init', '-b', defaultBranch, d], { encoding: 'utf8' });
    rawGit(d, 'config', 'user.name', 'Test');
    rawGit(d, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(d, 'README.md'), '# repo\n');
    rawGit(d, 'add', '-A');
    rawGit(d, 'commit', '-m', 'init');
    return d;
  }

  const epicTickets = (): Ticket[] => [
    ticket({ ref: trackerRef(10), title: 'Epic' }),
    ticket({ ref: trackerRef(11), parent: trackerRef(10), labels: ['ready-for-agent'] }),
    ticket({ ref: trackerRef(12), parent: trackerRef(10), labels: ['ready-for-agent'] }),
  ];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'harmonic-epic-branch-event-'));
    repo = makeRepo();
    asyncDb = await openAsyncDb(dir);
    wsId = await seedWorkspace(asyncDb, repo);
    settingsStore = await makeSettingsStore(dir);
    tasks = new TaskService(asyncDb, () => baselineConfig(), allWorkspaces(asyncDb, settingsStore));
    await new WorkspaceService(asyncDb, settingsStore).update(wsId, { isolationMode: 'worktree' });
  });
  afterEach(async () => {
    await asyncDb.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  it('holds an Epic-blocked Member as stale while epic/<ref> lacks the default branch tip, even with no commits of its own, and frees it after a refresh', async () => {
    const tickets = [
      ticket({ ref: trackerRef(10), title: 'Epic', blockedBy: [{ ref: trackerRef(20), title: 'Blocker Epic', state: 'open' }] }),
      ticket({ ref: trackerRef(11), parent: trackerRef(10), labels: ['ready-for-agent'] }),
      ticket({ ref: trackerRef(12), parent: trackerRef(10), labels: ['ready-for-agent'] }),
      ticket({ ref: trackerRef(20), title: 'Blocker Epic' }),
      ticket({ ref: trackerRef(21), parent: trackerRef(20), labels: ['ready-for-agent'] }),
    ];
    const mirrored = await mscan(tickets);
    const member = mirrored.find((t) => t.trackerRef === trackerRef(11))!;
    rawGit(repo, 'branch', 'epic/10');
    await tasks.setBaseBranch(member.id, 'epic/10');
    const refresh = new FakeRefresh();
    const coord = new EpicLifecycle(tasks, repo, fireAndForget);
    coord.attachRefreshTrigger(refresh);

    expect(await coord.memberBaseNotReady(await tasks.get(member.id))).toBe('ready');
    await coord.reconcile(tickets, mirrored);
    expect(refresh.calls).toEqual([]);

    writeFileSync(join(repo, 'blocker.txt'), 'blocker epic code\n');
    rawGit(repo, 'add', '-A');
    rawGit(repo, 'commit', '-m', 'blocker epic merged into develop');
    await coord.reconcile(tickets, mirrored);
    expect(refresh.calls).toContain('10');
    expect(await coord.memberBaseNotReady(await tasks.get(member.id))).toBe('stale');

    rawGit(repo, 'branch', '-f', 'epic/10', 'develop');
    await coord.reconcile(tickets, mirrored);
    expect(await coord.memberBaseNotReady(await tasks.get(member.id))).toBe('ready');
  });

  const blockedEpicTickets = (blockerState: 'open' | 'closed' = 'open'): Ticket[] => [
    ticket({ ref: trackerRef(10), title: 'Epic', blockedBy: [{ ref: trackerRef(20), title: 'Blocker Epic', state: blockerState }] }),
    ticket({ ref: trackerRef(11), parent: trackerRef(10), labels: ['ready-for-agent'] }),
    ticket({ ref: trackerRef(12), parent: trackerRef(10), labels: ['ready-for-agent'] }),
    ticket({ ref: trackerRef(20), title: 'Blocker Epic' }),
    ticket({ ref: trackerRef(21), parent: trackerRef(20), labels: ['ready-for-agent'] }),
  ];

  it('makes an Epic-blocked Member agent-workable once the blocker Epic is integrated into base and the real refresh brings the integration branch up to date', async () => {
    const tickets = blockedEpicTickets();
    const mirrored = await mscan(tickets);
    const member = mirrored.find((t) => t.trackerRef === trackerRef(11))!;
    rawGit(repo, 'branch', 'epic/10');
    await tasks.setBaseBranch(member.id, 'epic/10');
    const coord = new EpicLifecycle(tasks, repo, fireAndForget);
    coord.attachRefreshTrigger(new EpicRefresh({ dispatchResolve: async () => ({ status: 'dispatched' }), escalate: () => {} }));
    const view = async () => tasks.withDeps(await tasks.get(member.id));

    const held = await view();
    expect(held.epicBlockers).toEqual([{ ref: '20', kind: 'epic', heldEpic: '10', cycle: false }]);
    expect(held.agentWorkable).toBe(false);
    expect((await tasks.orderedEligibleWork(wsId)).map((t) => t.id)).not.toContain(member.id);

    rawGit(repo, 'checkout', '-b', 'epic/20');
    writeFileSync(join(repo, 'blocker.txt'), 'blocker epic code\n');
    rawGit(repo, 'add', '-A');
    rawGit(repo, 'commit', '-m', 'blocker epic work');
    rawGit(repo, 'checkout', 'develop');
    rawGit(repo, 'merge', '--no-ff', '-m', 'integrate epic 20', 'epic/20');
    await tasks.markEpicIntegrated(wsId, trackerRef(20), { mergeCommit: rawGit(repo, 'rev-parse', 'HEAD'), memberRefs: [trackerRef(21)] });

    expect((await view()).epicBlockers).toEqual([]);
    expect(await coord.memberBaseNotReady(await tasks.get(member.id))).toBe('stale');

    await coord.reconcile(blockedEpicTickets('closed'), mirrored);

    expect(rawGit(repo, 'branch', '--contains', 'develop', '--list', 'epic/10')).toContain('epic/10');
    expect(await coord.memberBaseNotReady(await tasks.get(member.id))).toBe('ready');
    const freed = await view();
    expect(freed.epicBlockers).toEqual([]);
    expect(freed.agentWorkable).toBe(true);
    expect((await tasks.orderedEligibleWork(wsId)).map((t) => t.id)).toContain(member.id);
  });

  it('refreshes a fresh integration branch with no commits of its own once base advances, and skips one that already contains base', async () => {
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);
    rawGit(repo, 'branch', 'epic/10');
    const refresh = new FakeRefresh();
    const coord = new EpicLifecycle(tasks, repo, fireAndForget);
    coord.attachRefreshTrigger(refresh);

    await coord.reconcile(tickets, mirrored);
    expect(refresh.calls).toEqual([]);

    writeFileSync(join(repo, 'advance.txt'), 'base moved\n');
    rawGit(repo, 'add', '-A');
    rawGit(repo, 'commit', '-m', 'base advances');
    await coord.reconcile(tickets, mirrored);
    expect(refresh.calls).toEqual(['10']);

    rawGit(repo, 'checkout', 'epic/10');
    rawGit(repo, 'merge', '--no-edit', 'develop');
    writeFileSync(join(repo, 'own.txt'), 'epic work\n');
    rawGit(repo, 'add', '-A');
    rawGit(repo, 'commit', '-m', 'epic own work');
    rawGit(repo, 'checkout', 'develop');
    await coord.reconcile(tickets, mirrored);
    expect(refresh.calls).toEqual(['10']);
  });

  it('leaves a running Member untouched when its Epic gains an unsatisfied blocker', async () => {
    const before = epicTickets();
    const mirrored = await mscan(before);
    const member = mirrored.find((t) => t.trackerRef === trackerRef(11))!;
    const claimed = await tasks.claimReady(member.id);
    expect(claimed?.state).toBe('working');
    const snapshot = await tasks.get(member.id);

    const blocked = blockedEpicTickets();
    await mscan(blocked);
    const coord = new EpicLifecycle(tasks, repo, fireAndForget);
    await coord.reconcile(blocked, await tasks.list());

    const after = await tasks.get(member.id);
    expect(after.state).toBe('working');
    expect(after.updatedAt).toBe(snapshot.updatedAt);
    expect((await tasks.withDeps(after)).epicBlockers).toEqual([{ ref: '20', kind: 'epic', heldEpic: '10', cycle: false }]);
  });

  it('fires branch-created once on the Epic timeline; a later idempotent reconcile does not repeat it', async () => {
    const epicMergeEvents = new EpicMergeEventStore(asyncDb);
    const workspace = (await allWorkspaces(asyncDb, settingsStore)()).find((w) => w.id === wsId)!;
    const service = new TrackerEpicService(tasks, async () => [workspace], { epicMergeEvents, fireAndForget, integration: 'lifecycle-only' });
    const epics = service.startWorkspace(workspace);
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);

    await epics.reconcile(tickets, mirrored);
    await epics.reconcile(tickets, mirrored);

    const rows = await epicMergeEvents.list(wsId, trackerRef(10));
    expect(rows.map((row) => row.step.step)).toEqual(['branch-created']);
    expect(rows[0]!.step).toMatchObject({ step: 'branch-created', branch: 'epic/10', fromBranch: 'develop' });
  });

  it('keeps branch-created on the timeline through a fresh "started" row, but slices mergeSteps to the current integration only', async () => {
    const epicMergeEvents = new EpicMergeEventStore(asyncDb);
    const workspace = (await allWorkspaces(asyncDb, settingsStore)()).find((w) => w.id === wsId)!;
    const service = new TrackerEpicService(tasks, async () => [workspace], { epicMergeEvents, fireAndForget, integration: 'lifecycle-only' });
    const epics = service.startWorkspace(workspace);
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);
    await epics.reconcile(tickets, mirrored);

    await epicMergeEvents.append(wsId, trackerRef(10), { step: 'started', baseBranch: 'develop', taskBranch: 'epic/10' });
    await epicMergeEvents.append(wsId, trackerRef(10), { step: 'merged', mergeOid: 'deadbeef' });

    const detail = await service.epicDetail(wsId, trackerRef(10));

    expect(detail!.timelineEvents.map((event) => event.step.step)).toEqual(['branch-created', 'started', 'merged']);
    expect(detail!.mergeSteps.map((step) => step.step)).toEqual(['started', 'merged']);
  });

  it('dedupes a repeated branch-create-failed across polls — the same failure is recorded once', async () => {
    // A branch literally named "epic" collides with the "epic/<ref>" namespace,
    // so every attempt to cut epic/10 fails the same way, every poll.
    rawGit(repo, 'branch', 'epic');
    const epicMergeEvents = new EpicMergeEventStore(asyncDb);
    const workspace = (await allWorkspaces(asyncDb, settingsStore)()).find((w) => w.id === wsId)!;
    const errors: string[] = [];
    const service = new TrackerEpicService(tasks, async () => [workspace], { epicMergeEvents, fireAndForget, integration: 'lifecycle-only', onError: (message) => errors.push(message) });
    const epics = service.startWorkspace(workspace);
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);

    await epics.reconcile(tickets, mirrored);
    await epics.reconcile(tickets, mirrored);
    await epics.reconcile(tickets, mirrored);

    const rows = await epicMergeEvents.list(wsId, trackerRef(10));
    expect(rows.map((row) => row.step.step)).toEqual(['branch-create-failed']);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every((message) => message.includes("cannot lock ref 'refs/heads/epic/10': 'refs/heads/epic' exists"))).toBe(true);
  });
});

describe('reduceMemberState (issue #161)', () => {
  const row = (over: Partial<{ state: string; escalated: boolean }>) =>
    ({ state: 'ready', escalated: false, ...over }) as never;
  it('maps a done member Task to completed', () => {
    expect(reduceMemberState(row({ state: 'done' }))).toBe('completed');
  });
  it('maps an escalated / failed / cancelled member to blocked', () => {
    expect(reduceMemberState(row({ state: 'escalated' }))).toBe('blocked');
    expect(reduceMemberState(row({ state: 'cancelled' }))).toBe('blocked');
  });
  it('maps everything else (and a missing Task) to pending', () => {
    expect(reduceMemberState(row({ state: 'working' }))).toBe('pending');
    expect(reduceMemberState(undefined)).toBe('pending');
  });
});

describe('EpicLifecycle whole-Epic integrate trigger (issue #161)', () => {
  let dir: string;
  let asyncDb: AsyncDbHandle;
  let settingsStore: SettingsStore;
  let tasks: TaskService;
  let wsId: number;
  const mscan = (tickets: Ticket[]) => mirrorScan(tasks, tickets, wsId);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'harmonic-epic-integrate-'));
    asyncDb = await openAsyncDb(dir);
    await seedWorkspace(asyncDb);
    settingsStore = await makeSettingsStore(dir);
    tasks = new TaskService(asyncDb, () => baselineConfig(), allWorkspaces(asyncDb, settingsStore));
    wsId = (await allWorkspaces(asyncDb, settingsStore)())[0]!.id;
    await new WorkspaceService(asyncDb, settingsStore).update(wsId, { isolationMode: 'worktree' });
  });
  afterEach(async () => {
    await asyncDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  class FakeIntegrate implements EpicIntegrateTrigger {
    readonly calls: { ref: TrackerRef; members: MemberMergeState[] }[] = [];
    async submit(target: { ref: TrackerRef; members: MemberMergeState[] }) {
      this.calls.push({ ref: target.ref, members: target.members });
      return { status: 'noop' as const };
    }
  }

  const epicTickets = (): Ticket[] => [
    ticket({ ref: trackerRef(10), title: 'Epic' }),
    ticket({ ref: trackerRef(11), parent: trackerRef(10), labels: ['ready-for-agent'] }),
    ticket({ ref: trackerRef(12), parent: trackerRef(10), labels: ['ready-for-agent'] }),
  ];
  const memberTaskId = async (ref: TrackerRef) => (await tasks.list()).find((t) => t.trackerRef === ref)!.id;

  it('offers each derived Epic for an integrate attempt with its members reduced from live Task state', async () => {
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);
    const git = new FakeGit(['epic/10'], 'develop');
    const trigger = new FakeIntegrate();
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);
    coord.attachIntegrateTrigger(trigger);
    await tasks.setState(await memberTaskId(trackerRef(11)), 'done');
    await tasks.setState(await memberTaskId(trackerRef(12)), 'done');

    await coord.reconcile(tickets, mirrored);

    expect(trigger.calls).toEqual([{ ref: '10', members: ['completed', 'completed'] }]);
  });

  it('reduces an escalated member to blocked in the integrate attempt', async () => {
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);
    const git = new FakeGit(['epic/10'], 'develop');
    const trigger = new FakeIntegrate();
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);
    coord.attachIntegrateTrigger(trigger);
    await tasks.setState(await memberTaskId(trackerRef(11)), 'done');
    await tasks.escalate(await memberTaskId(trackerRef(12)), 'escalated to human: attempt 2 of 2 failed');

    await coord.reconcile(tickets, mirrored);

    expect(trigger.calls).toHaveLength(1);
    expect(trigger.calls[0]!.members.slice().sort()).toEqual(['blocked', 'completed']);
  });

  it('runs the integrate pass even with an empty ready frontier (all members completed)', async () => {
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);
    const git = new FakeGit(['epic/10'], 'develop');
    const trigger = new FakeIntegrate();
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);
    coord.attachIntegrateTrigger(trigger);
    await tasks.setState(await memberTaskId(trackerRef(11)), 'done');
    await tasks.setState(await memberTaskId(trackerRef(12)), 'done');

    await coord.reconcile(tickets, mirrored);
    expect(trigger.calls).toHaveLength(1);
  });

  it('offers a closed Epic whose integration branch still holds unmerged work for integrate', async () => {
    const tickets = [
      ticket({ ref: trackerRef(10), title: 'Epic', state: 'closed', closedAt: '2026-08-08T00:00:00Z' }),
      ticket({ ref: trackerRef(11), parent: trackerRef(10), state: 'closed', closedAt: '2026-08-08T00:00:00Z' }),
      ticket({ ref: trackerRef(12), parent: trackerRef(10), state: 'closed', closedAt: '2026-08-08T00:00:00Z' }),
    ];
    const mirrored = await mscan(tickets);
    const git = new FakeGit(['epic/10'], 'develop');
    const trigger = new FakeIntegrate();
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);
    coord.attachIntegrateTrigger(trigger);
    await tasks.setState(await memberTaskId(trackerRef(11)), 'done');
    await tasks.setState(await memberTaskId(trackerRef(12)), 'done');

    await coord.reconcile(tickets, mirrored);

    expect(trigger.calls).toEqual([{ ref: '10', members: ['completed', 'completed'] }]);
  });

  it('does not offer a closed Epic with no integration branch (nothing to fold)', async () => {
    const tickets = [
      ticket({ ref: trackerRef(10), title: 'Epic', state: 'closed', closedAt: '2026-08-08T00:00:00Z' }),
      ticket({ ref: trackerRef(11), parent: trackerRef(10), state: 'closed', closedAt: '2026-08-08T00:00:00Z' }),
    ];
    const mirrored = await mscan(tickets);
    const git = new FakeGit([], 'develop');
    const trigger = new FakeIntegrate();
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);
    coord.attachIntegrateTrigger(trigger);
    await tasks.setState(await memberTaskId(trackerRef(11)), 'done');

    await coord.reconcile(tickets, mirrored);

    expect(trigger.calls).toEqual([]);
  });
});

describe('EpicLifecycle.retireIntegrationBranch (issue #159)', () => {
  let dir: string;
  let asyncDb: AsyncDbHandle;
  let settingsStore: SettingsStore;
  let tasks: TaskService;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'harmonic-epic-retire-'));
    asyncDb = await openAsyncDb(dir);
    await seedWorkspace(asyncDb);
    settingsStore = await makeSettingsStore(dir);
    tasks = new TaskService(asyncDb, () => baselineConfig(), allWorkspaces(asyncDb, settingsStore));
  });
  afterEach(async () => {
    await asyncDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('retires in a disposable worktree and records the branch retirement', async () => {
    const git = new FakeGit(['epic/10']);
    const events = new EpicMergeEventStore(asyncDb);
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);
    coord.attachIntegrationBranchRetired(async ({ epicRef, branch, baseBranch }) => {
      await events.append(1, epicRef, { step: 'retired', branch, baseBranch });
    });
    const addWorktree = vi.spyOn(Git, 'addDetachedWorktree').mockResolvedValue('');
    const removeWorktree = vi.spyOn(Git, 'removeWorktree').mockResolvedValue(undefined);

    await coord.retireIntegrationBranch(trackerRef(10));
    expect(git.deleted).toEqual(['epic/10']);
    expect(git.deleteDirs[0]).not.toBe(dir);
    expect(addWorktree).toHaveBeenCalledOnce();
    expect(removeWorktree).toHaveBeenCalledOnce();
    expect((await events.list(1, trackerRef(10))).map((event) => event.step)).toEqual([
      { step: 'retired', branch: 'epic/10', baseBranch: 'develop' },
    ]);

    await coord.retireIntegrationBranch(trackerRef(10));
    expect(git.deleted).toEqual(['epic/10']);
    expect(await events.list(1, trackerRef(10))).toHaveLength(1);
    addWorktree.mockRestore();
    removeWorktree.mockRestore();
  });

  it('keeps an uncontained or checked-out integration branch', async () => {
    const git = new FakeGit(['epic/10']);
    git.contained.delete('epic/10');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.retireIntegrationBranch(trackerRef(10));
    expect(git.deleted).toEqual([]);

    git.contained.add('epic/10');
    git.checkedOut.add('epic/10');
    await coord.retireIntegrationBranch(trackerRef(10));
    expect(git.deleted).toEqual([]);
  });

  it('retires in a disposable worktree without changing the base checkout (#700)', async () => {
    const repo = join(dir, 'repo');
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    execFileSync('git', ['init', '-b', 'develop', repo], { encoding: 'utf8' });
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    git('add', 'base.txt');
    git('commit', '-m', 'init');
    git('branch', 'epic/10');
    git('checkout', '-b', 'parked');
    const baseHead = git('rev-parse', 'HEAD');
    const baseStatus = git('status', '--porcelain');

    await new EpicLifecycle(tasks, repo, fireAndForget).retireIntegrationBranch(trackerRef(10));

    expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('parked');
    expect(git('rev-parse', 'HEAD')).toBe(baseHead);
    expect(git('status', '--porcelain')).toBe(baseStatus);
    expect(git('branch', '--list', 'epic/10')).toBe('');
    expect(git('worktree', 'list', '--porcelain')).not.toContain('harmonic-merge-');
  });

  it('deletes the branch under the base repo lock, not a lock keyed on the ephemeral worktree path', async () => {
    const repo = join(dir, 'repo');
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    execFileSync('git', ['init', '-b', 'develop', repo], { encoding: 'utf8' });
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('commit', '--allow-empty', '-m', 'init');
    git('branch', 'epic/10');
    const unlocked = AsyncLocalStorage.snapshot();
    const order: string[] = [];
    let competitor: Promise<void> = Promise.resolve();
    const realDelete = Git.deleteBranch;
    const deleteBranch = vi.spyOn(Git, 'deleteBranch').mockImplementation(async (worktreeDir, branch) => {
      competitor = unlocked(() => withRepoLock(repo, async () => { order.push('competing repo-lock holder'); }));
      const deleted = await realDelete(worktreeDir, branch);
      order.push('delete');
      return deleted;
    });
    try {
      await new EpicLifecycle(tasks, repo, fireAndForget).retireIntegrationBranch(trackerRef(10));
      await competitor;
    } finally {
      deleteBranch.mockRestore();
    }

    expect(order).toEqual(['delete', 'competing repo-lock holder']);
    expect(git('branch', '--list', 'epic/10')).toBe('');
  });
});

describe('TaskService.setBaseBranch (issue #159)', () => {
  let dir: string;
  let asyncDb: AsyncDbHandle;
  let settingsStore: SettingsStore;
  let tasks: TaskService;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'harmonic-setbase-'));
    asyncDb = await openAsyncDb(dir);
    await seedWorkspace(asyncDb);
    settingsStore = await makeSettingsStore(dir);
    tasks = new TaskService(asyncDb, () => baselineConfig(), allWorkspaces(asyncDb, settingsStore));
  });
  afterEach(async () => {
    await asyncDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('sets the column and is an idempotent no-op when unchanged', async () => {
    const t = await tasks.create({ prompt: 'do a thing' });
    expect(t.baseBranch).toBeNull();

    const set = await tasks.setBaseBranch(t.id, 'epic/7');
    expect(set.baseBranch).toBe('epic/7');

    const before = (await tasks.get(t.id)).updatedAt;
    const again = await tasks.setBaseBranch(t.id, 'epic/7');
    expect(again.baseBranch).toBe('epic/7');
    expect(again.updatedAt).toBe(before);

    expect((await tasks.setBaseBranch(t.id, null)).baseBranch).toBeNull();
  });
});

describe('EpicLifecycle direct-mode Epics (isolationMode "direct", ADR-0001 direct-mode epics)', () => {
  let dir: string;
  let asyncDb: AsyncDbHandle;
  let settingsStore: SettingsStore;
  let tasks: TaskService;
  let wsId: number;
  const mscan = (tickets: Ticket[]) => mirrorScan(tasks, tickets, wsId);
  const baseOf = async (ref: TrackerRef) => (await tasks.list()).find((t) => t.trackerRef === ref)?.baseBranch;
  const idOf = async (ref: TrackerRef) => (await tasks.list()).find((t) => t.trackerRef === ref)!.id;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'harmonic-epic-direct-'));
    asyncDb = await openAsyncDb(dir);
    await seedWorkspace(asyncDb, dir);
    settingsStore = await makeSettingsStore(dir);
    tasks = new TaskService(asyncDb, () => baselineConfig(), allWorkspaces(asyncDb, settingsStore));
    wsId = (await allWorkspaces(asyncDb, settingsStore)())[0]!.id;
  });
  afterEach(async () => {
    await asyncDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const epicTickets = (): Ticket[] => [
    ticket({ ref: trackerRef(10), title: 'Epic' }),
    ticket({ ref: trackerRef(11), parent: trackerRef(10), labels: ['ready-for-agent'] }),
    ticket({ ref: trackerRef(12), parent: trackerRef(10), labels: ['ready-for-agent'] }),
  ];

  it('cuts no epic/<ref> branch and sets no base branch for an all-direct Epic', async () => {
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);
    const git = new FakeGit([], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, mirrored);

    expect(git.created).toEqual([]);
    expect(await baseOf(trackerRef(11))).toBeNull();
    expect(await baseOf(trackerRef(12))).toBeNull();
  });

  it('a direct member with a null base is never base-gated', async () => {
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);
    const git = new FakeGit([], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);
    await coord.reconcile(tickets, mirrored);

    const m11 = (await tasks.list()).find((t) => t.trackerRef === trackerRef(11))!;
    expect(m11.isolationMode).toBe('direct');
    expect(m11.baseBranch).toBeNull();
    expect(coord.awaitsBase(m11)).toBe(false);
    expect(await coord.memberBaseNotReady(m11)).toBe('ready');
  });

  it('a mixed Epic cuts the branch and sets it only on the worktree member', async () => {
    const tickets = epicTickets();
    await mscan(tickets);
    await tasks.update(await idOf(trackerRef(11)), { isolationMode: 'worktree' });
    const git = new FakeGit([], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, await tasks.list());

    expect(git.created).toEqual(['epic/10']);
    expect(await baseOf(trackerRef(11))).toBe('epic/10');
    expect(await baseOf(trackerRef(12))).toBeNull();
  });

  it('resets a legacy pre-spawn direct member of a MIXED Epic whose base still points at epic/<ref>', async () => {
    const tickets = epicTickets();
    await mscan(tickets);
    await tasks.update(await idOf(trackerRef(11)), { isolationMode: 'worktree' });
    await tasks.setBaseBranch(await idOf(trackerRef(12)), 'epic/10');
    const git = new FakeGit(['epic/10'], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, await tasks.list());

    expect(await baseOf(trackerRef(12))).toBeNull();
  });

  it('leaves a legacy all-direct Epic\'s member base untouched — an in-place Epic never reconciles epic/<ref> either way', async () => {
    const tickets = epicTickets();
    await mscan(tickets);
    await tasks.setBaseBranch(await idOf(trackerRef(11)), 'epic/10');
    const git = new FakeGit(['epic/10'], 'develop');
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);

    await coord.reconcile(tickets, await tasks.list());

    expect(git.created).toEqual([]);
    expect(await baseOf(trackerRef(11))).toBe('epic/10');
    const m11 = (await tasks.list()).find((t) => t.trackerRef === trackerRef(11))!;
    expect(coord.awaitsBase(m11)).toBe(false);
    expect(await coord.memberBaseNotReady(m11)).toBe('ready');
    expect(coord.isInPlace(trackerRef(10), await tasks.list())).toBe(true);
  });

  it('offers a legacy all-direct Epic for whole-Epic integrate with inPlace and leftBranch set once its members are done', async () => {
    const tickets = epicTickets();
    await mscan(tickets);
    await tasks.setState(await idOf(trackerRef(11)), 'done');
    await tasks.setState(await idOf(trackerRef(12)), 'done');
    const git = new FakeGit(['epic/10'], 'develop');
    const trigger = new (class implements EpicIntegrateTrigger {
      calls: { ref: TrackerRef; inPlace?: boolean; leftBranch?: string }[] = [];
      async submit(target: { ref: TrackerRef; inPlace?: boolean; leftBranch?: string }) {
        this.calls.push({ ref: target.ref, inPlace: target.inPlace, leftBranch: target.leftBranch });
        return { status: 'noop' as const };
      }
    })();
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);
    coord.attachIntegrateTrigger(trigger);

    await coord.reconcile(tickets, await tasks.list());

    expect(trigger.calls).toEqual([{ ref: '10', inPlace: true, leftBranch: 'epic/10' }]);
    expect(git.created).toEqual([]);
  });

  it('develop advance does not refresh an in-place Epic\'s legacy branch, even with a same-ref worktree Task in another Workspace', async () => {
    const tickets = epicTickets();
    const mirrored = await mscan(tickets);
    const now = Date.now();
    const otherWsId = (
      await asyncDb.write((db) =>
        db.insert(workspaces).values({ name: 'Other', workingDir: '/other-repo', createdAt: now, updatedAt: now }).returning().get(),
      )
    ).id;
    const otherTask = await mirrorScan(tasks, [ticket({ ref: trackerRef(11), title: 'Same ref, other repo' })], otherWsId);
    await tasks.update(otherTask[0]!.id, { isolationMode: 'worktree' });
    const git = new FakeGit(['epic/10'], 'develop');
    git.current.delete('epic/10');
    const refresh = new FakeRefresh();
    const coord = new EpicLifecycle(tasks, dir, fireAndForget, git);
    coord.attachWorkspace(wsId);
    coord.attachRefreshTrigger(refresh);

    await coord.reconcile(tickets, mirrored);

    expect(refresh.calls).toEqual([]);
  });
});
