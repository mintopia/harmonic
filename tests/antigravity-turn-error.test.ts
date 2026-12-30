import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { openAsyncDb } from '../src/db/async.js';
import { antigravityReplyLog } from '../src/execution/harness/antigravity-log.js';
import { AttemptStore } from '../src/domain/attempts.js';
import { TaskService } from '../src/domain/tasks.js';
import { VerificationCoordinator, type VerificationCoordinatorDeps } from '../src/execution/verification-coordinator.js';
import { createAcpCriticDrive } from '../src/verification/critic.js';
import { baselineConfig, type AppConfig, type DeepPartial, type HarnessConfig } from '../src/config.js';
import { allWorkspaces, makeSettingsStore, seedWorkspace, startServer, testSpawnProcessGroup, waitFor, type TestServer } from './helpers.js';

const AGENT = resolve(import.meta.dirname, 'fixtures/antigravity-turn-agent.mjs');
const REASON = '⚠ agent executor error: generating and executing: Error 400, Message: API key not valid.';

let server: TestServer | undefined;
let brain: string | undefined;
const newBrain = () => mkdtempSync(join(tmpdir(), 'agy-turn-'));
const { timeoutMs: replyLogTimeoutMs } = antigravityReplyLog;
beforeAll(() => {
  // Must stay well above the fake agent's 300ms `late-quote` delay.
  antigravityReplyLog.timeoutMs = 1_000;
});
afterAll(() => {
  antigravityReplyLog.timeoutMs = replyLogTimeoutMs;
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  if (brain) rmSync(brain, { recursive: true, force: true });
  brain = undefined;
});

const harness = (turn: string, dir: string, env: Record<string, string> = {}): HarnessConfig => ({
  command: process.execPath, args: [AGENT], env: { FAKE_BRAIN: dir, FAKE_TURN: turn, ...env }, sessionLogDir: dir,
  models: [{ id: 'gemini-4-neon-high' }], defaultModel: 'gemini-4-neon-high', cacheWarmSeconds: 300,
});

const runCritic = async (turn: string, env?: Record<string, string>) => {
  const dir = newBrain();
  try {
    return await createAcpCriticDrive(testSpawnProcessGroup).run({
      harness: harness(turn, dir, env), harnessId: 'antigravity', model: 'gemini-4-neon-high', cwd: process.cwd(), prompt: 'review', timeoutMs: 20_000,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe('an Antigravity error sent as a reply', () => {
  it.concurrent.each(['error', 'work-then-error', 'quote-then-error', 'unreadable-log'])('fails the turn with its message (%s)', async (turn) => {
    await expect(runCritic(turn)).rejects.toMatchObject({ message: REASON });
  });

  it.concurrent('fails the turn when masking held back the end of the message before the error', async () => {
    const drive = runCritic('ends-like-key', { GEMINI_API_KEY: 'AIzaSettingsKey0123456789' });
    await expect(drive).rejects.toMatchObject({ message: REASON });
  });

  it.concurrent.each(['quote', 'late-quote', 'mentions-error'])('does not fail a turn whose real reply contains the error text (%s)', async (turn) => {
    expect((await runCritic(turn)).output).toContain(REASON);
  });

  const start = async (turn: string): Promise<TestServer> => {
    brain = newBrain();
    server = await startServer({
      harnesses: { antigravity: harness(turn, brain) }, defaults: { harness: 'antigravity' }, chat: { harness: 'antigravity', model: 'gemini-4-neon-high' },
    } as DeepPartial<AppConfig>);
    return server;
  };

  const settledTask = async (turn: string) => {
    const s = await start(turn);
    const { body: task } = await s.api('POST', '/api/tasks', { harness: 'antigravity', prompt: 'hi' });
    await s.api('POST', `/api/tasks/${task.id}/run`);
    const state = await waitFor(async () => {
      const current = (await s.api('GET', `/api/tasks/${task.id}`)).body.state;
      return current === 'done' || current === 'escalated' ? current : undefined;
    }, { timeoutMs: 30_000 });
    const attempt = (await s.api('GET', `/api/tasks/${task.id}/attempts/current`)).body;
    return { state, attempt };
  };

  it('fails the Attempt with its message and keeps the Usage of the work before it', async () => {
    const { state, attempt } = await settledTask('work-then-error');
    expect(state).toBe('escalated');
    expect(attempt.state).toBe('failed');
    expect(attempt.reason).toContain(REASON);
    expect(attempt.usage.models['gemini-4-neon-high']).toMatchObject({ inputTokens: 100, outputTokens: 10 });
  });

  it('keeps Usage already recorded when a later turn fails before spending anything', async () => {
    const { attempt } = await settledTask('work-then-error,error');
    expect(attempt.reason).toContain(REASON);
    expect(attempt.usage?.models['gemini-4-neon-high']).toMatchObject({ inputTokens: 100, outputTokens: 10 });
  });

  it('completes a Task whose agent quotes the error in a real reply', async () => {
    expect((await settledTask('quote')).state).toBe('done');
  });

  const heldTask = async () => {
    const s = await start('held-error');
    const { body: task } = await s.api('POST', '/api/tasks', { harness: 'antigravity', prompt: 'hi' });
    await s.api('POST', `/api/tasks/${task.id}/run`);
    const dir = brain!;
    await waitFor(async () => existsSync(join(dir, 'holding')));
    const settle = async (state: string) => {
      writeFileSync(join(dir, 'release'), '');
      return waitFor(async () => {
        const { body } = await s.api('GET', `/api/tasks/${task.id}`);
        return body.state === state ? body : undefined;
      });
    };
    return { s, dir, id: task.id as number, settle };
  };

  it('still escalates at once when the agent asked for a human before the error', async () => {
    const { s, dir, id, settle } = await heldTask();
    expect(s.app.ctx.runner.markEscalate(id, 'which API?')).toBe(true);
    expect((await settle('escalated')).escalationReason).toContain('the agent asked for a human: which API?');
    expect(readFileSync(join(dir, 'spawns'), 'utf8')).toHaveLength(1);
  });

  it('still pauses when the operator paused before the error', async () => {
    const { s, id, settle } = await heldTask();
    expect((await s.api('POST', `/api/tasks/${id}/pause`)).status).toBeLessThan(300);
    await settle('paused');
    const { body: attempt } = await s.api('GET', `/api/tasks/${id}/attempts/current`);
    expect(attempt.state).not.toBe('failed');
    await waitFor(async () => s.app.ctx.runner.activeCount === 0);
    expect((await s.api('GET', `/api/tasks/${id}`)).body.state).toBe('paused');
  });

  it('shows its message as the error of a Conversation turn and keeps the Usage', async () => {
    const s = await start('work-then-error');
    const { body: conversation } = await s.api('POST', '/api/conversations', {});
    await s.api('POST', `/api/conversations/${conversation.id}/turns`, { text: 'hi' });
    const lifecycle = await waitFor(async () => {
      const { events } = (await s.api('GET', `/api/conversations/${conversation.id}/events`)).body;
      return events.find((e: any) => e.type === 'lifecycle');
    });
    expect(lifecycle.payload).toEqual({ event: 'error', message: REASON });
    const ended = await waitFor(async () => {
      const { body } = await s.api('GET', `/api/conversations/${conversation.id}`);
      return body.state === 'ended' ? body : undefined;
    });
    expect(ended.usage.models['gemini-4-neon-high']).toMatchObject({ inputTokens: 100, outputTokens: 10 });
  });

  it('fails an Epic resolve turn and keeps its Usage', async () => {
    const dir = (brain = newBrain());
    const db = await openAsyncDb(dir);
    try {
      await seedWorkspace(db, dir);
      const attempts = new AttemptStore(db);
      const run = await attempts.create((await new TaskService(db, () => baselineConfig(), allWorkspaces(db, await makeSettingsStore(dir))).create({ prompt: 'p' })).id);
      const coordinator = new VerificationCoordinator({
        attempts, criticDrive: createAcpCriticDrive(testSpawnProcessGroup), events: {},
        sessionStore: { recordDispatch: async () => ({ id: null }) },
        activeRuns: { getToolCallTotals: () => new Map(), setToolCallTotals: () => {}, nextProgressSequence: () => 1, deleteToolCallTotals: () => {} },
      } as unknown as VerificationCoordinatorDeps);
      const turn = coordinator.runEpicAgentTurn({
        task: { workspaceId: 1, epicRef: 7 }, run, harness: harness('work-then-error', dir), harnessId: 'antigravity', model: 'gemini-4-neon-high', cwd: process.cwd(), prompt: 'resolve', timeoutMs: 20_000,
      } as unknown as Parameters<VerificationCoordinator['runEpicAgentTurn']>[0]);
      await expect(turn).rejects.toMatchObject({ message: REASON });
      expect(JSON.parse((await attempts.get(run.id)).usage!).models['gemini-4-neon-high']).toMatchObject({ inputTokens: 100, outputTokens: 10 });
    } finally {
      await db.close();
    }
  });
});
