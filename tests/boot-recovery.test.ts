import { describe, it, expect, afterEach } from 'vitest';
import { createClient } from '@libsql/client';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, stubHarness, waitFor, waitForTaskDone, type TestServer } from './helpers.js';
import { verificationCommandSchema } from '../src/config.js';

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

const tmpDirs: string[] = [];
const tmpPath = (prefix: string) => {
  const p = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(p);
  return p;
};

function makeRepo(): string {
  const dir = tmpPath('harmonic-boot-recovery-repo-');
  execFileSync('git', ['init', '-b', 'main', dir], { encoding: 'utf8' });
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(dir, 'README.md'), '# repo\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'init');
  return dir;
}

function passingVerifier() {
  return verificationCommandSchema.parse({ id: 'cmd-pass', command: process.execPath, args: ['-e', 'process.exit(0)'], timeoutSeconds: 30 });
}

describe('boot crash-recovery', () => {
  let server: TestServer;

  afterEach(async () => {
    await server.close();
  });

  it('re-queues a Task stuck `working` with no Run row on the next boot', async () => {
    server = await startServer();
    const created = await server.api('POST', '/api/tasks', { prompt: 'stuck mid-launch' });
    const id = created.body.id as number;
    const dataDir = server.dataDir;

    await server.app.close();
    const sqlite = createClient({ url: `file:${join(dataDir, 'harmonic.db')}` });
    await sqlite.execute({ sql: 'UPDATE tasks SET state = ? WHERE id = ?', args: ['working', id] });
    sqlite.close();

    server = await startServer(undefined, { dataDir });
    const recovered = await server.api('GET', `/api/tasks/${id}`);
    expect(recovered.body.state).toBe('ready');
  });

  it('leaves an escalated ticket untouched across a restart — no sweep moves a human decision', async () => {
    server = await startServer({ ...stubHarness(), maxAttempts: 1 });
    const created = await server.api('POST', '/api/tasks', { prompt: JSON.stringify({ exit: 'crash-before-response' }) });
    const started = await server.api('POST', `/api/tasks/${created.body.id}/run`);
    await waitFor(async () => (await server.api('GET', `/api/tasks/${created.body.id}`)).body.state === 'escalated');
    const dataDir = server.dataDir;
    const attemptId = started.body.id as number;
    const taskId = created.body.id as number;
    const before = await server.api('GET', `/api/tasks/${created.body.id}`);

    await server.app.close();
    const attemptSnapshot = async () => {
      const check = createClient({ url: `file:${join(dataDir, 'harmonic.db')}` });
      const rows = await check.execute({ sql: 'SELECT id, state, reason FROM attempts WHERE task_id = ?', args: [taskId] });
      check.close();
      return rows.rows;
    };
    const attemptsBefore = await attemptSnapshot();
    server = await startServer({ ...stubHarness(), maxAttempts: 1 }, { dataDir });

    const task = await server.api('GET', `/api/tasks/${created.body.id}`);
    expect(task.body).toMatchObject({ state: 'escalated', escalationReason: before.body.escalationReason });
    const run = await server.api('GET', `/api/attempts/${attemptId}`);
    expect(run.body.state).toBe('failed');
    await server.app.close();
    expect(await attemptSnapshot()).toEqual(attemptsBefore);
    server = await startServer({ ...stubHarness(), maxAttempts: 1 }, { dataDir });
  });

  it(
    'settles a merged Task as done across restarts whatever state its settle left behind — not re-picked, no double-merge (#427)',
    async () => {
      const config = { ...stubHarness(), defaults: { isolationMode: 'worktree' as const }, maxAttempts: 1 };
      server = await startServer(config);
      const direct = await server.api('POST', '/api/tasks', {
        prompt: JSON.stringify({ stopReason: 'end_turn' }),
        isolationMode: 'direct',
        workingDir: tmpPath('harmonic-boot-recovery-direct-'),
      });
      const directId: number = direct.body.id;
      const directAttemptId: number = (await server.api('POST', `/api/tasks/${directId}/run`)).body.id;
      await waitForTaskDone(server, directId);
      const wsId = (await server.app.ctx.workspaces.list())[0]!.id;
      const repo = makeRepo();
      await server.legacy.setWorkspace(wsId, { taskPreMergeCommands: [{ kind: 'local', enabled: true, command: passingVerifier() }] });
      await server.app.ctx.workspaces.update(wsId, { workingDir: repo });

      const created = await server.api('POST', '/api/tasks', { prompt: JSON.stringify({ writeFiles: { 'impl.txt': 'implementation\n' } }) });
      const taskId: number = created.body.id;
      const started = await server.api('POST', `/api/tasks/${taskId}/run`);
      const attemptId: number = started.body.id;
      await waitForTaskDone(server, taskId);
      const dataDir = server.dataDir;
      const mainTipAfterMerge = git(repo, 'rev-parse', 'main');

      // `done`: settled cleanly. `working`: settle died before the Task reached done.
      // `escalated`: accepted-then-merged, settle died. `ready`: the verify/requeue
      // loop requeued the Task while its accept-merge was still in flight.
      for (const leftState of ['done', 'working', 'escalated', 'ready']) {
        await server.app.close();
        const sqlite = createClient({ url: `file:${join(dataDir, 'harmonic.db')}` });
        await sqlite.execute({ sql: 'UPDATE tasks SET state = ? WHERE id = ?', args: [leftState, taskId] });
        sqlite.close();

        server = await startServer(config, { dataDir });

        const task = await server.api('GET', `/api/tasks/${taskId}`);
        expect(task.body.state, `left ${leftState}`).toBe('done');
        const run = await server.api('GET', `/api/attempts/${attemptId}`);
        expect(run.body.state, `left ${leftState}`).toBe('completed');
        expect(git(repo, 'rev-parse', 'main'), `left ${leftState}`).toBe(mainTipAfterMerge);
        expect((await server.api('GET', `/api/tasks/${directId}`)).body.state, 'direct-mode done Task').toBe('done');
        expect((await server.api('GET', `/api/attempts/${directAttemptId}`)).body.state, 'direct-mode Attempt').toBe('completed');

        const check = createClient({ url: `file:${join(dataDir, 'harmonic.db')}` });
        const rows = await check.execute({ sql: 'SELECT id FROM attempts WHERE task_id = ?', args: [taskId] });
        check.close();
        expect(rows.rows, `left ${leftState}`).toHaveLength(1);
      }
    },
  );

  afterEach(() => {
    for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
});
