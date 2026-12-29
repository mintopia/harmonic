import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAcpCriticDrive } from '../src/verification/critic.js';
import type { AppConfig, DeepPartial, HarnessConfig } from '../src/config.js';
import { startServer, testSpawnProcessGroup, waitFor, type TestServer } from './helpers.js';

const AGENT = resolve(import.meta.dirname, 'fixtures/antigravity-turn-agent.mjs');
const REASON = '⚠ agent executor error: generating and executing: Error 400, Message: API key not valid.';

let server: TestServer | undefined;
let brain: string;
beforeEach(() => {
  brain = mkdtempSync(join(tmpdir(), 'agy-turn-'));
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(brain, { recursive: true, force: true });
});

const harness = (turn: string): HarnessConfig => ({
  command: process.execPath, args: [AGENT], env: { FAKE_BRAIN: brain, FAKE_TURN: turn }, sessionLogDir: brain,
  models: [{ id: 'gemini-4-neon-high' }], defaultModel: 'gemini-4-neon-high', cacheWarmSeconds: 300,
});

const runCritic = (turn: string) =>
  createAcpCriticDrive(testSpawnProcessGroup).run({
    harness: harness(turn), harnessId: 'antigravity', model: 'gemini-4-neon-high', cwd: process.cwd(), prompt: 'review', timeoutMs: 20_000,
  });

describe('an Antigravity error sent as a reply', () => {
  it.each(['error', 'work-then-error', 'quote-then-error', 'unreadable-log'])('fails the turn with its message (%s)', async (turn) => {
    await expect(runCritic(turn)).rejects.toMatchObject({ message: REASON });
  });

  it('fails the turn when masking held back the end of the message before the error', async () => {
    const drive = createAcpCriticDrive(testSpawnProcessGroup).run({
      harness: { ...harness('ends-like-key'), env: { FAKE_BRAIN: brain, FAKE_TURN: 'ends-like-key', GEMINI_API_KEY: 'AIzaSettingsKey0123456789' } },
      harnessId: 'antigravity', model: 'gemini-4-neon-high', cwd: process.cwd(), prompt: 'review', timeoutMs: 20_000,
    });
    await expect(drive).rejects.toMatchObject({ message: REASON });
  });

  it.each(['quote', 'late-quote', 'mentions-error'])('does not fail a turn whose real reply contains the error text (%s)', async (turn) => {
    expect((await runCritic(turn)).output).toContain(REASON);
  });

  const start = async (turn: string): Promise<TestServer> => {
    server = await startServer({
      harnesses: { antigravity: harness(turn) }, defaults: { harness: 'antigravity' }, chat: { harness: 'antigravity', model: 'gemini-4-neon-high' },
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
});
