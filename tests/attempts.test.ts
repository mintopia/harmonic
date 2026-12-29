import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAsyncDb, type AsyncDbHandle } from '../src/db/async.js';
import { baselineConfig } from '../src/config.js';
import { AttemptStore } from '../src/domain/attempts.js';
import { TaskService } from '../src/domain/tasks.js';
import { WorkspaceService } from '../src/domain/workspaces.js';
import type { SettingsStore } from '../src/server/settings-store.js';
import { allWorkspaces, makeSettingsStore, seedWorkspace } from './helpers.js';
import { workflowStepRuns, attempts as attemptsTable } from '../src/db/schema.js';
import { WorkflowStepRunStore } from '../src/domain/workflow-step-runs.js';
import { trackerRef } from '../src/tracker/adapter.js';

describe('AttemptStore', () => {
  let dir: string;
  let db: AsyncDbHandle;
  let settingsStore: SettingsStore;
  let attempts: AttemptStore;
  let taskId: number;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'harmonic-attempts-'));
    db = await openAsyncDb(dir);
    await seedWorkspace(db);
    settingsStore = await makeSettingsStore(dir);
    const tasks = new TaskService(db, () => baselineConfig(), allWorkspaces(db, settingsStore));
    taskId = (await tasks.create({ prompt: 'timeline', state: 'ready' })).id;
    attempts = new AttemptStore(db);
  });

  afterEach(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('ensures numbered attempts per ticket and orders their task timeline', async () => {
    const first = await attempts.ensureForRun(taskId, 1, 10);
    const second = await attempts.ensureForRun(taskId, 2, 20);
    expect(await attempts.ensureForRun(taskId, 1, 99)).toEqual(first);
    expect((await attempts.listForTask(taskId)).map((attempt) => attempt.number)).toEqual([1, 2]);

    await attempts.finish(first.id, 'passed', 15);

    expect(second.state).toBe('running');
  });

  it('accumulates agent turns once per turn across a resumed task attempt', async () => {
    const run = await attempts.create(taskId);
    await Promise.all([attempts.addAgentDuration(run.id, 12), attempts.addAgentDuration(run.id, 18)]);
    expect((await attempts.get(run.id)).agentDurationMs).toBe(30);
    expect((await attempts.create(taskId)).agentDurationMs).toBe(30);
    await expect(attempts.measureAgentTurn(run.id, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error('failed turn');
    })).rejects.toThrow('failed turn');
    expect((await attempts.get(run.id)).agentDurationMs).toBeGreaterThan(30);
    await attempts.update(run.id, { agentDurationMs: null });
    await attempts.addAgentDuration(run.id, 5);
    expect((await attempts.get(run.id)).agentDurationMs).toBeNull();
  });

  it('persists the PR/MR URL an Attempt opened, null until one is recorded', async () => {
    const run = await attempts.create(taskId);
    expect((await attempts.get(run.id)).pullRequestUrl).toBeNull();
    await attempts.update(run.id, { pullRequestUrl: 'https://github.com/o/r/pull/9' });
    expect((await attempts.get(run.id)).pullRequestUrl).toBe('https://github.com/o/r/pull/9');
  });

  it('round-trips every PR/MR an Attempt opened, null until recorded', async () => {
    const run = await attempts.create(taskId);
    expect((await attempts.get(run.id)).pullRequests).toBeNull();
    const opened = [{ repo: '.', url: 'https://github.com/o/r/pull/9' }, { repo: 'services/api', url: 'https://github.com/o/api/pull/3' }];
    await attempts.update(run.id, { pullRequests: opened });
    expect((await attempts.get(run.id)).pullRequests).toEqual(opened);
  });

  it('numbers and lists an Epic timeline independently of its Task attempts', async () => {
    const workspace = new WorkspaceService(db, settingsStore);
    const workspaceId = (await workspace.create({ name: 'Epic workspace', workingDir: dir, trackerEnabled: true })).id;
    const tasks = new TaskService(db, () => baselineConfig(), allWorkspaces(db, settingsStore));
    await tasks.syncEpics(workspaceId, [{ ref: trackerRef(526), kind: 'epic' }]);

    const first = await attempts.createForEpic({ workspaceId, epicRef: trackerRef(526) });
    await attempts.addAgentDuration(first.id, 25);
    await attempts.finish(first.id, 'passed');
    const second = await attempts.createForEpic({ workspaceId, epicRef: trackerRef(526) });

    expect((await attempts.get(first.id)).agentDurationMs).toBe(25);
    expect(first).toMatchObject({ taskId: null, workspaceId, epicRef: '526', number: 1, agentDurationMs: 0 });
    expect(second).toMatchObject({ taskId: null, workspaceId, epicRef: '526', number: 2 });
    expect(await attempts.listForEpic({ workspaceId, epicRef: trackerRef(526) })).toMatchObject([
      { id: first.id, number: 1, state: 'passed' },
      { id: second.id, number: 2, state: 'running' },
    ]);
    expect(await attempts.listForTask(taskId)).toHaveLength(0);
  });
  it('deletes a Workspace whose Epic Attempt has a step run', async () => {
    const workspace = new WorkspaceService(db, settingsStore);
    const workspaceId = (await workspace.create({ name: 'Epic delete', workingDir: dir, trackerEnabled: true })).id;
    await new TaskService(db, () => baselineConfig(), allWorkspaces(db, settingsStore)).syncEpics(workspaceId, [{ ref: trackerRef(526), kind: 'epic' }]);
    const epicAttempt = await attempts.createForEpic({ workspaceId, epicRef: trackerRef(526) });
    await new WorkflowStepRunStore(db).start({ workspaceId, epicRef: trackerRef(526), workflowRef: 'epic@1', stepId: 'verify', position: 0, action: 'run', attempt: 1, attemptId: epicAttempt.id });

    await workspace.delete(workspaceId);

    expect(await db.read((d) => d.select().from(attemptsTable).where(eq(attemptsTable.id, epicAttempt.id)).all())).toHaveLength(0);
    expect(await db.read((d) => d.select().from(workflowStepRuns).where(eq(workflowStepRuns.attemptId, epicAttempt.id)).all())).toHaveLength(0);
  });

  it('deleting a Task removes its step runs', async () => {
    const tasks = new TaskService(db, () => baselineConfig(), allWorkspaces(db, settingsStore));
    const task = await tasks.create({ prompt: 'delete me', state: 'ready' });
    const run = await attempts.create(task.id);
    const store = new WorkflowStepRunStore(db);
    await store.start({ taskId: task.id, workflowRef: 'implement@1', stepId: 'build', position: 0, action: 'agent', attempt: 1, attemptId: run.id });
    await store.start({ taskId: task.id, workflowRef: 'implement@1', stepId: 'cleanup', position: 1, action: 'cleanup', attempt: null });

    await tasks.delete(task.id);

    expect(await db.read((d) => d.select().from(workflowStepRuns).where(eq(workflowStepRuns.taskId, task.id)).all())).toHaveLength(0);
    expect(await db.read((d) => d.select().from(attemptsTable).where(eq(attemptsTable.id, run.id)).all())).toHaveLength(0);
  });
});
