import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GlobalPause } from '../src/execution/global-pause.js';
import { cancelRunningTasks, ownWorkingDir, startServer, stubHarness, waitFor, type TestServer } from './helpers.js';

describe('Global Pause (issue #505)', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer({ ...stubHarness(), autoRunner: { enabled: false, maxConcurrentAttempts: 1 } });
  });

  afterAll(async () => {
    await cancelRunningTasks(server);
    await server.close();
  });

  it('excludes paused time from a real Task agent turn', async () => {
    expect((await server.api('POST', '/api/global-pause')).status).toBe(200);
    const created = await server.api('POST', '/api/tasks', { prompt: JSON.stringify({
      delayMs: 70,
      updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } }],
    }) });
    const started = await server.api('POST', `/api/tasks/${created.body.id}/run`);
    expect(started.status).toBe(201);
    expect((await server.app.ctx.attempts.get(started.body.id)).agentDurationMs).toBe(0);
    const pausedAt = performance.now();
    await new Promise((resolve) => setTimeout(resolve, 160));
    const resumedAt = performance.now();
    expect((await server.app.ctx.attempts.get(started.body.id)).agentDurationMs).toBe(0);

    expect((await server.api('DELETE', '/api/global-pause')).status).toBe(200);
    await waitFor(async () => (await server.app.ctx.tasks.get(created.body.id)).state === 'done' ? true : undefined);
    const completedAt = performance.now();
    const attempt = await server.app.ctx.attempts.get(started.body.id);
    expect(attempt.agentDurationMs ?? 0).toBeGreaterThanOrEqual(60);
    expect(completedAt - pausedAt - (attempt.agentDurationMs ?? 0)).toBeGreaterThanOrEqual(resumedAt - pausedAt - 10);
  });

  it('freezes running work, pauses new manual starts, and resumes independently of the Auto-Runner master switch', async () => {
    const running = await server.api('POST', '/api/tasks', { prompt: JSON.stringify({ exit: 'hang' }) });
    const runningAttempt = await server.api('POST', `/api/tasks/${running.body.id}/run`);
    await waitFor(async () => ((await server.app.ctx.tasks.get(running.body.id)).state === 'working' ? true : undefined));

    expect(await server.api('POST', '/api/global-pause')).toMatchObject({ status: 200, body: { paused: true } });
    await waitFor(async () => ((await server.app.ctx.tasks.get(running.body.id)).state === 'paused' ? true : undefined));
    expect((await server.api('GET', '/api/config')).body.autoRunner.enabled).toBe(false);

    const queued = await server.api('POST', '/api/tasks', { prompt: JSON.stringify({ exit: 'hang' }), workingDir: ownWorkingDir() });
    const started = await server.api('POST', `/api/tasks/${queued.body.id}/run`);
    expect(started.status).toBe(201);
    expect((await server.app.ctx.tasks.get(queued.body.id)).state).toBe('paused');

    expect(await server.api('DELETE', '/api/global-pause')).toMatchObject({ status: 200, body: { paused: false } });
    await waitFor(async () => ((await server.app.ctx.tasks.get(queued.body.id)).state === 'working' ? true : undefined));
    const events = await server.api('GET', `/api/attempts/${runningAttempt.body.id}/events`);
    expect(events.body.events.filter((event: { type: string }) => event.type === 'lifecycle').map((event: { payload: unknown }) => event.payload)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: 'paused', reason: 'global pause' }),
        expect.objectContaining({ event: 'resumed', reason: 'global pause cleared' }),
      ]),
    );
    const attempts = await server.app.ctx.attempts.listForTask(queued.body.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ id: started.body.id, number: 1 });
    expect((await server.api('GET', '/api/config')).body.autoRunner.enabled).toBe(false);
  });

  it('restores the latch without treating a per-Task pause as a fleet pause', async () => {
    const task = await server.app.ctx.tasks.create({ prompt: 'paused at boot' });
    await server.app.ctx.tasks.setState(task.id, 'working');
    await server.app.ctx.tasks.setState(task.id, 'paused');
    const latch = new GlobalPause(server.app.ctx.tasks, server.app.ctx.runner, server.app.ctx.asyncDb);

    await latch.rebuild();

    expect(latch.isLatched).toBe(false);
    await latch.pause();

    const rebuilt = new GlobalPause(server.app.ctx.tasks, server.app.ctx.runner, server.app.ctx.asyncDb);
    await rebuilt.rebuild();

    expect(rebuilt.isLatched).toBe(true);
  });
});
