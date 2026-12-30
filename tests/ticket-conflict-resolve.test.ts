import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baselineConfig } from '../src/config.js';
import { resolveRoute } from '../src/domain/route.js';
import { Git } from '../src/execution/git.js';
import { MergeCoordinator, type MergeCoordinatorDeps } from '../src/execution/merge-coordinator.js';
import { bundledEnginePrompts } from '../src/domain/bundled-prompts.js';
import type { AttemptRow, TaskRow } from '../src/db/schema.js';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tmp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

async function ticketRepo(branchFile: string): Promise<string> {
  const repo = tmp('harmonic-ticket-conflict-');
  execFileSync('git', ['init', '-b', 'main', repo], { encoding: 'utf8' });
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'initial');
  const wt = join(tmp('harmonic-ticket-conflict-wt-'), 'ticket');
  await Git.addWorktree(repo, wt, 'ticket/1', 'main');
  writeFileSync(join(wt, branchFile), 'branch version\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-m', 'branch work');
  return repo;
}

async function conflictedRepo(): Promise<string> {
  const repo = await ticketRepo('base.txt');
  writeFileSync(join(repo, 'base.txt'), 'main version\n');
  git(repo, 'commit', '-am', 'main edits base.txt');
  return repo;
}

function setup(repo: string, conflictResolveTurns: number, resolveOnTurn: number) {
  const prompts: string[] = [];
  const drive = {
    run: async (req: { prompt: string; cwd: string }) => {
      prompts.push(req.prompt);
      if (prompts.length >= resolveOnTurn) {
        writeFileSync(join(req.cwd, 'base.txt'), 'resolved\n');
        git(req.cwd, 'add', 'base.txt');
      }
      return { output: 'ok', permissionRequests: [] };
    },
  };
  const coordinator = new MergeCoordinator({
    getConfig: baselineConfig,
    prompts: bundledEnginePrompts,
    attempts: { appendEvent: async () => ({}), addAgentDuration: vi.fn(async () => {}) },
    criticDrive: drive,
    routing: { ticketRoute: async () => resolveRoute(baselineConfig(), 'claude', 'm', null) },
  } as unknown as MergeCoordinatorDeps);
  const task = { id: 1, workingDir: repo, conflictResolveTurns, workspaceId: 1 } as TaskRow;
  const run = { id: 1, number: 1, baseBranch: 'main', branch: 'ticket/1' } as AttemptRow;
  return { prompts, merge: () => coordinator.mergeTicket(task, run), resolve: () => coordinator.resolveTicketConflict(task, run, 'conflict: base.txt') };
}

describe('Ticket merge conflict resolve turns', () => {
  it('merges when a resolve turn settles the conflict within the bound', async () => {
    const repo = await conflictedRepo();
    const { prompts, resolve } = setup(repo, 2, 2);
    const outcome = await resolve();
    expect(outcome).toMatchObject({ ok: true, resolved: { turns: 2, files: ['base.txt'] } });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('base.txt');
    expect(prompts[0]).toContain(`the repository \`${repo}\``);
    expect(git(repo, 'show', 'main:base.txt')).toBe('resolved');
  });

  it('escalates with the reason when conflicts remain after the last turn', async () => {
    const repo = await conflictedRepo();
    const { prompts, resolve } = setup(repo, 2, 99);
    const outcome = await resolve();
    expect(outcome).toMatchObject({ ok: false, reason: 'conflict', conflictedFiles: ['base.txt'] });
    expect(!outcome.ok && outcome.detail).toContain('2 automated resolve turns could not settle');
    expect(prompts).toHaveLength(2);
    expect(git(repo, 'show', 'main:base.txt')).toBe('main version');
  });

  it('escalates immediately with 0 turns', async () => {
    const repo = await conflictedRepo();
    const { prompts, resolve } = setup(repo, 0, 1);
    expect(await resolve()).toMatchObject({ ok: false, reason: 'conflict', detail: 'conflict: base.txt' });
    expect(prompts).toHaveLength(0);
  });
});

describe('Ticket merge', () => {
  it('merges a clean branch into the checked-out base with a two-parent commit', async () => {
    const repo = await ticketRepo('feature.txt');
    const [baseTip, ticketTip] = [git(repo, 'rev-parse', 'main'), git(repo, 'rev-parse', 'ticket/1')];
    const { prompts, merge } = setup(repo, 2, 1);

    const outcome = await merge();

    expect(outcome).toEqual({ ok: true, mode: 'cas', oid: git(repo, 'rev-parse', 'main'), baseBranch: 'main', branch: 'ticket/1' });
    expect(git(repo, 'log', '-1', '--format=%P', 'main')).toBe(`${baseTip} ${ticketTip}`);
    expect(git(repo, 'branch', '--show-current')).toBe('main');
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(repo, 'feature.txt'), 'utf8')).toBe('branch version\n');
    expect(prompts).toHaveLength(0);
  });

  it('refuses a clean merge into a base checkout with uncommitted changes', async () => {
    const repo = await ticketRepo('feature.txt');
    const baseTip = git(repo, 'rev-parse', 'main');
    writeFileSync(join(repo, 'operator.txt'), 'wip\n');

    expect(await setup(repo, 2, 1).merge()).toMatchObject({ ok: false, reason: 'fallback-pr-manual', detail: expect.stringContaining('has uncommitted changes') });

    expect(git(repo, 'rev-parse', 'main')).toBe(baseTip);
    expect(git(repo, 'status', '--porcelain')).toBe('?? operator.txt');
  });

  it('runs resolve turns when the branch conflicts', async () => {
    const repo = await conflictedRepo();
    const { prompts, merge } = setup(repo, 2, 1);
    expect(await merge()).toMatchObject({ ok: true, resolved: { turns: 1, files: ['base.txt'] } });
    expect(prompts).toHaveLength(1);
    expect(git(repo, 'show', 'main:base.txt')).toBe('resolved');
  });

  it("reports git's own conflict output when resolve turns are disabled", async () => {
    const repo = await conflictedRepo();
    const outcome = await setup(repo, 0, 1).merge();
    expect(outcome).toMatchObject({ ok: false, reason: 'conflict', detail: expect.stringContaining('Merge conflict in base.txt') });
    expect(git(repo, 'show', 'main:base.txt')).toBe('main version');
  });

  it('fails the merge without throwing when git refuses it for a reason other than a conflict', async () => {
    const repo = await ticketRepo('feature.txt');
    const baseTip = git(repo, 'rev-parse', 'main');
    const unrelated = git(repo, 'commit-tree', '-m', 'unrelated root', 'ticket/1^{tree}');
    git(repo, 'update-ref', 'refs/heads/ticket/1', unrelated);

    expect(await setup(repo, 0, 1).merge()).toMatchObject({ ok: false, reason: 'conflict', detail: expect.stringContaining('unrelated histories') });

    expect(git(repo, 'rev-parse', 'main')).toBe(baseTip);
  });
});
