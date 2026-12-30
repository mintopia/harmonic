import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, stubHarness, waitFor, type TestServer } from './helpers.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });

const initRepo = (dir: string): void => {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'initial');
};

const HANGING_AGENT = JSON.stringify({ exit: 'hang' });

describe('direct-mode Tasks whose repo sets overlap take turns (#1061)', () => {
  let server: TestServer;
  let homeDir: string;
  let childDir: string;
  let home: number;
  let child: number;
  const homeDirs: string[] = [];

  beforeAll(async () => {
    server = await startServer(stubHarness());
  });

  beforeEach(async () => {
    homeDir = mkdtempSync(join(tmpdir(), 'harmonic-overlap-'));
    homeDirs.push(homeDir);
    childDir = join(homeDir, 'services/api');
    initRepo(homeDir);
    writeFileSync(join(homeDir, '.gitignore'), '/services/api/\n');
    git(homeDir, 'add', '.gitignore');
    git(homeDir, 'commit', '-q', '-m', 'ignore the child');
    initRepo(childDir);
    home = await createWorkspace(`Home ${homeDirs.length}`, homeDir);
    child = await createWorkspace(`Child ${homeDirs.length}`, childDir);
  });

  afterEach(async () => {
    await server.api('PATCH', '/api/config', { autoRunner: { enabled: false } });
    // Ready and escalated Tasks go too, so a later test's Auto-Runner finds none.
    for (const { id } of await server.app.ctx.tasks.list({ state: ['draft', 'ready', 'working', 'paused', 'escalated'] })) {
      const { status } = await server.api('POST', `/api/tasks/${id}/cancel`);
      // 409 means the Task settled between the list and the cancel.
      if (status !== 200 && status !== 409) throw new Error(`cancelling task ${id} failed with ${status}`);
    }
  });

  afterAll(async () => {
    await server.close();
    for (const dir of homeDirs) rmSync(dir, { recursive: true, force: true });
  });

  const createWorkspace = async (name: string, workingDir: string): Promise<number> => {
    const created = await server.api('POST', '/api/workspaces', { name, workingDir });
    expect(created.status).toBe(201);
    return created.body.id;
  };

  const createTask = async (workspaceId: number, isolationMode: 'direct' | 'worktree' = 'direct'): Promise<number> => {
    const created = await server.api('POST', '/api/tasks', { prompt: HANGING_AGENT, workspaceId, isolationMode });
    expect(created.status).toBe(201);
    return created.body.id;
  };

  const task = async (id: number) => (await server.api('GET', `/api/tasks/${id}`)).body;
  const start = (id: number) => server.api('POST', `/api/tasks/${id}/run`);
  const enableAutoRunner = () => server.api('PATCH', '/api/config', { autoRunner: { enabled: true, maxConcurrentAttempts: 5 } });
  const waitForState = (id: number, state: string) => waitFor(async () => (await task(id)).state === state);

  it.each([
    { first: 'the Home Repo', second: 'the Child Repo', homeFirst: true },
    { first: 'the Child Repo', second: 'the Home Repo', homeFirst: false },
  ])('holds a Task in $second while one runs in $first, names it, then starts it', async ({ homeFirst }) => {
    const [firstWorkspace, secondWorkspace] = homeFirst ? [home, child] : [child, home];
    const first = await createTask(firstWorkspace);
    expect((await start(first)).status).toBe(201);
    const second = await createTask(secondWorkspace);
    await enableAutoRunner();

    await waitFor(async () => (await task(second)).skipReason === `Work Context held by task ${first} (working)`);
    expect((await task(second)).state).toBe('ready');

    await server.api('POST', `/api/tasks/${first}/cancel`);
    await waitForState(second, 'working');
  });

  it.each([
    { order: 'Home Repo first', homeFirst: true },
    { order: 'Child Repo first', homeFirst: false },
  ])('refuses a manual start on an overlapping folder and leaves the Task ready ($order)', async ({ homeFirst }) => {
    const [firstWorkspace, secondWorkspace] = homeFirst ? [home, child] : [child, home];
    const first = await createTask(firstWorkspace);
    const second = await createTask(secondWorkspace);
    expect((await start(first)).status).toBe(201);

    const refused = await start(second);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toContain(`task ${first} (working)`);
    expect((await task(second)).state).toBe('ready');
    expect((await server.api('GET', `/api/tasks/${second}/attempts`)).body.attempts).toHaveLength(0);
  });

  it('starts only one of two overlapping Tasks started by hand at the same moment', async () => {
    const ids = [await createTask(home), await createTask(child)];
    const statuses = (await Promise.all(ids.map(start))).map((response) => response.status);
    expect(statuses.sort()).toEqual([201, 409]);
  });

  it('does not wait on a Child Repo that is switched off in the Home Repo', async () => {
    const saved = await server.api('PATCH', `/api/workspaces/${home}`, { disabledChildRepos: ['services/api'] });
    expect(saved.status).toBe(200);
    expect((await start(await createTask(home))).status).toBe(201);
    expect((await start(await createTask(child))).status).toBe(201);
  });

  it('keeps the repo set a Task started with when the Child Repo is switched off mid-run', async () => {
    expect((await start(await createTask(home))).status).toBe(201);
    await server.api('PATCH', `/api/workspaces/${home}`, { disabledChildRepos: ['services/api'] });
    expect((await start(await createTask(child))).status).toBe(409);
  });

  it('does not make a worktree-mode Task wait, or be waited on', async () => {
    expect((await start(await createTask(home, 'worktree'))).status).toBe(201);
    expect((await start(await createTask(child))).status).toBe(201);
    expect((await start(await createTask(home, 'worktree'))).status).toBe(201);
  });

  it('runs two Child Repos of one Home Repo side by side', async () => {
    const siblingDir = join(homeDir, 'services/web');
    initRepo(siblingDir);
    const sibling = await createWorkspace(`Sibling ${homeDirs.length}`, siblingDir);
    expect((await start(await createTask(child))).status).toBe(201);
    expect((await start(await createTask(sibling))).status).toBe(201);
  });

  it('holds the folder while the Task using it is paused', async () => {
    const first = await createTask(home);
    expect((await start(first)).status).toBe(201);
    await server.app.ctx.tasks.pause(first);

    const refused = await start(await createTask(child));
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toContain(`task ${first} (paused)`);
    await server.app.ctx.tasks.resume(first);
  });

  it('refuses to retry an escalated Task straight away on a busy folder, leaving it escalated', async () => {
    const escalated = await createTask(child);
    await server.app.ctx.tasks.escalate(escalated, 'needs a decision');
    const first = await createTask(home);
    expect((await start(first)).status).toBe(201);

    const refused = await server.api('POST', `/api/tasks/${escalated}/retry`, { guidance: 'try again', startNow: true });
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toContain(`task ${first} (working)`);
    expect((await task(escalated)).state).toBe('escalated');
  });
});
