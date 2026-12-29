import { afterEach, describe, expect, it, vi } from 'vitest';
import { Git } from '../src/execution/git.js';
import { worktreeId } from '../src/domain/worktree-inventory.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, waitFor, connectFirehose, type TestServer } from './helpers.js';

describe('worktree inventory API (issue #482)', () => {
  let server: TestServer | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await server?.close();
    server = undefined;
  });

  it('serves a read-time snapshot and broadcasts complete inventory refreshes', async () => {
    server = await startServer();
    const snapshot = await server.api('GET', '/api/worktrees');
    expect(snapshot.status).toBe(200);
    expect(snapshot.body).toMatchObject({ worktrees: expect.any(Array), total: expect.any(Number) });

    const { messages, close } = await connectFirehose(server);

    server.app.ctx.bus.emit('worktrees', [{
      workspaceId: 1,
      path: '/trees/task-1',
      branch: 'harmonic/task-1',
      subject: { kind: 'task', taskId: 1, title: 'Issue 1' },
      sizeBytes: 4,
      dirty: false,
      changeCount: 0,
      unsavedClones: [],
      state: 'Active',
    }]);

    // The boot-time worktree reconcile broadcasts an empty snapshot whose timing
    // races this emit, so wait for the refresh carrying task-1, not the first
    // 'worktrees' message.
    await expect(waitFor(async () => messages.find((message): message is { type: 'worktrees'; worktrees: Array<{ path?: string }> } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'worktrees'
      && Array.isArray((message as { worktrees?: unknown }).worktrees)
      && (message as { worktrees: Array<{ path?: string }> }).worktrees.some((entry) => entry.path === '/trees/task-1'),
    ))).resolves.toMatchObject({ worktrees: [{ state: 'Active', path: '/trees/task-1' }] });
    close();
  });

  it('filters inventory and cleanup controls to the requested Workspace', async () => {
    server = await startServer();
    const first = {
      workspaceId: 1,
      path: `${server.dataDir}/worktrees/task-1`,
      branch: 'harmonic/task-1',
      subject: { kind: 'task' as const, taskId: 1, title: 'First' },
      sizeBytes: null,
      dirty: false,
      changeCount: 0,
      unsavedClones: [],
      state: 'Active' as const,
    };
    const second = { ...first, workspaceId: 2, path: `${server.dataDir}/worktrees/task-2`, branch: 'harmonic/task-2', subject: { kind: 'task' as const, taskId: 2, title: 'Second' } };
    vi.spyOn(server.app.ctx.worktreeInventory, 'snapshot').mockResolvedValue([first, second]);

    const global = await server.api('GET', '/api/worktrees');
    const scoped = await server.api('GET', '/api/worktrees?workspaceId=1');
    const cleanup = await server.api('POST', `/api/worktrees/${worktreeId(first)}/cleanup?workspaceId=2`);

    expect(global.body.worktrees).toHaveLength(2);
    expect(scoped.body).toMatchObject({ total: 1, worktrees: [expect.objectContaining({ workspaceId: 1 })] });
    expect(cleanup.status).toBe(404);
  });

  it('lets an operator force-clean a managed worktree and its branch', async () => {
    server = await startServer();
    vi.spyOn(server.app.ctx.worktreeInventory, 'snapshot').mockResolvedValue([
      {
        workspaceId: 1,
        path: `${server.dataDir}/worktrees/task-42`,
        branch: 'harmonic/task-42',
        subject: { kind: 'task', taskId: 42, title: 'Issue 42' },
        sizeBytes: null,
        dirty: true,
        changeCount: 2,
        unsavedClones: [],
        state: 'Dirty',
      },
    ]);
    vi.spyOn(Git, 'assertRemovable').mockResolvedValue();
    const remove = vi.spyOn(Git, 'removeWorktreeAndDeleteBranch').mockResolvedValue(true);

    const response = await server.api('POST', `/api/worktrees/${worktreeId({ workspaceId: 1, path: `${server.dataDir}/worktrees/task-42` })}/cleanup`);

    expect(response).toMatchObject({ status: 200, body: { removed: true } });
    expect(remove).toHaveBeenCalledWith(
      expect.any(String),
      `${server.dataDir}/worktrees/task-42`,
      'harmonic/task-42',
      expect.any(Function),
      { discardClones: false },
    );
  });

  it('lists only the dirty files that a managed worktree cleanup would discard', async () => {
    server = await startServer();
    const path = `${server.dataDir}/worktrees/task-42`;
    vi.spyOn(server.app.ctx.worktreeInventory, 'snapshot').mockResolvedValue([
      {
        workspaceId: 1,
        path,
        branch: 'harmonic/task-42',
        subject: { kind: 'task', taskId: 42, title: 'Issue 42' },
        sizeBytes: null,
        dirty: true,
        changeCount: 2,
        unsavedClones: [],
        state: 'Dirty',
      },
    ]);
    vi.spyOn(Git, 'dirtyFiles').mockResolvedValue(['src/changed.ts', 'untracked.txt']);

    const response = await server.api('GET', `/api/worktrees/${worktreeId({ workspaceId: 1, path })}/dirty-files`);

    expect(response).toMatchObject({ status: 200, body: { files: ['src/changed.ts', 'untracked.txt'], clones: [] } });
    expect(Git.dirtyFiles).toHaveBeenCalledWith(path);
  });

  it('refuses force-cleanup outside the managed worktree root', async () => {
    server = await startServer();
    vi.spyOn(server.app.ctx.worktreeInventory, 'snapshot').mockResolvedValue([
      {
        workspaceId: 1,
        path: '/outside/task-42',
        branch: 'harmonic/task-42',
        subject: { kind: 'task', taskId: 42, title: 'Issue 42' },
        sizeBytes: null,
        dirty: null,
        changeCount: null,
        unsavedClones: [],
        state: 'Unreadable',
      },
    ]);
    vi.spyOn(Git, 'assertRemovable').mockResolvedValue();
    const remove = vi.spyOn(Git, 'removeWorktreeAndDeleteBranch').mockResolvedValue(true);

    const response = await server.api('POST', `/api/worktrees/${worktreeId({ workspaceId: 1, path: '/outside/task-42' })}/cleanup`);

    expect(response).toMatchObject({ status: 403, body: { error: { code: 'forbidden' } } });
    expect(remove).not.toHaveBeenCalled();
  });

  it('returns a concurrent cleanup outcome without treating it as an unknown worktree', async () => {
    server = await startServer();
    const path = `${server.dataDir}/worktrees/task-42`;
    vi.spyOn(server.app.ctx.worktreeInventory, 'snapshot').mockResolvedValue([
      {
        workspaceId: 1,
        path,
        branch: 'harmonic/task-42',
        subject: { kind: 'task', taskId: 42, title: 'Issue 42' },
        sizeBytes: null,
        dirty: null,
        changeCount: null,
        unsavedClones: [],
        state: 'Stale',
      },
    ]);
    vi.spyOn(Git, 'assertRemovable').mockResolvedValue();
    vi.spyOn(Git, 'removeWorktreeAndDeleteBranch').mockResolvedValue(false);

    const response = await server.api('POST', `/api/worktrees/${worktreeId({ workspaceId: 1, path })}/cleanup`);

    expect(response).toMatchObject({ status: 200, body: { removed: false } });
  });

  it('force-cleans an orphan inventory row by its opaque id', async () => {
    server = await startServer();
    const path = `${server.dataDir}/worktrees/orphan`;
    vi.spyOn(server.app.ctx.worktreeInventory, 'snapshot').mockResolvedValue([
      {
        workspaceId: 1,
        path,
        branch: 'harmonic/orphan',
        subject: null,
        sizeBytes: null,
        dirty: null,
        changeCount: null,
        unsavedClones: [],
        state: 'Orphan',
      },
    ]);
    vi.spyOn(Git, 'assertRemovable').mockResolvedValue();
    const remove = vi.spyOn(Git, 'removeWorktreeAndDeleteBranch').mockResolvedValue(true);

    const response = await server.api('POST', `/api/worktrees/${worktreeId({ workspaceId: 1, path })}/cleanup`);

    expect(response).toMatchObject({ status: 200, body: { removed: true } });
    expect(remove).toHaveBeenCalledOnce();
  });

  it('shows a kept clone, refuses a plain cleanup, and removes it only when told to discard clones', async () => {
    server = await startServer();
    const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const commit = (dir: string, file: string) => {
      writeFileSync(join(dir, file), file);
      git(dir, 'add', '-f', file);
      git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', file);
    };
    const repo = mkdtempSync(join(tmpdir(), 'harmonic-kept-repo-'));
    try {
      git(repo, 'init', '-q', '-b', 'main');
      writeFileSync(join(repo, '.gitignore'), 'lib/\n');
      git(repo, 'add', '.gitignore');
      commit(repo, 'README.md');
      const workspace = await server.api('POST', '/api/workspaces', { name: 'Kept', workingDir: repo });
      const worktree = join(server.dataDir, 'worktrees', 'task-900');
      git(repo, 'worktree', 'add', '-q', '-b', 'harmonic/task-900', worktree);
      execFileSync('git', ['clone', '-q', `file://${repo}`, join(worktree, 'lib')], { stdio: 'ignore' });
      commit(join(worktree, 'lib'), 'work.txt');
      const clones = [{ path: 'lib', reason: '1 unpushed commit' }];

      const listed = await server.api('GET', `/api/worktrees?workspaceId=${workspace.body.id}`);
      expect(listed.body.worktrees).toEqual([expect.objectContaining({ path: worktree, dirty: false, unsavedClones: clones })]);
      const id = listed.body.worktrees[0].id;
      expect((await server.api('GET', `/api/worktrees/${id}/dirty-files`)).body).toEqual({ files: [], clones });

      const refused = await server.api('POST', `/api/worktrees/${id}/cleanup`);
      expect(refused).toMatchObject({ status: 409, body: { error: { code: 'conflict', message: expect.stringContaining('lib (1 unpushed commit)') } } });
      expect(existsSync(join(worktree, 'lib', 'work.txt'))).toBe(true);

      expect(await server.api('POST', `/api/worktrees/${id}/cleanup?discardClones=true`)).toMatchObject({ status: 200, body: { removed: true } });
      expect(existsSync(worktree)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
