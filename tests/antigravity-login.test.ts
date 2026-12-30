import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAcpCriticDrive } from '../src/verification/critic.js';
import type { AppConfig, DeepPartial } from '../src/config.js';
import { connectFirehose, startServer, testSpawnProcessGroup, waitFor, type FirehoseClient, type TestServer } from './helpers.js';

const AGENT = resolve(import.meta.dirname, 'fixtures/antigravity-acp-agent.mjs');
const SETTINGS_KEY = 'AIzaSettingsKey0123456789';
const INHERITED_KEY = 'AIzaInheritedKey0123456789';
const LOGIN_HELP = /agy login.*GEMINI_API_KEY/s;

const harness = (env: Record<string, string>) => ({
  command: process.execPath, args: [AGENT], env, models: [{ id: 'm' }], defaultModel: 'm', cacheWarmSeconds: 300,
});

const serverConfig = (env: Record<string, string>) =>
  ({ harnesses: { antigravity: harness(env) }, defaults: { harness: 'antigravity' }, chat: { harness: 'antigravity', model: 'm' } }) as DeepPartial<AppConfig>;

let server: TestServer | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await server?.close();
  server = undefined;
});

function filesContaining(dir: string, text: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== 'settings.yaml')
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).includes(text));
}

function captureLogs(): () => string {
  const lines: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
  }
  return () => lines.join('');
}

describe('Antigravity login', () => {
  const critic = (env: Record<string, string>, continueSessionId?: string) => {
    const updates: unknown[] = [];
    const run = createAcpCriticDrive(testSpawnProcessGroup).run({
      harness: harness(env), harnessId: 'antigravity', model: 'm', cwd: process.cwd(), prompt: 'review', timeoutMs: 10_000,
      onUpdate: (update) => updates.push(update),
      ...(continueSessionId ? { continueSessionId } : {}),
    });
    return { run, updates };
  };

  it.each([['opens', undefined], ['resumes', 'earlier']])('a Critic %s its Session on the settings key and never repeats the key', async (_name, sessionId) => {
    const { run, updates } = critic({ GEMINI_API_KEY: SETTINGS_KEY }, sessionId);
    const result = await run;
    expect(result.output).toBe('login=api-key keyInEnv=true key *** end');
    expect(result.sessionId).toBe(sessionId ?? 's1');
    expect(JSON.stringify(updates)).not.toContain(SETTINGS_KEY);
    const streamed = updates.map((u) => (u as { content?: { text?: string } }).content?.text ?? '').join('');
    expect(streamed).toBe(result.output);
  });

  it('a Critic on a Google login ignores a key inherited from the environment', async () => {
    vi.stubEnv('GEMINI_API_KEY', INHERITED_KEY);
    expect((await critic({ FAKE_GOOGLE_LOGIN: '1' }).run).output).toBe('login=google keyInEnv=false');
  });

  it.each([['open', undefined], ['resume', 'earlier']])('a Critic that cannot %s its Session says how to log in', async (_name, sessionId) => {
    vi.stubEnv('GEMINI_API_KEY', INHERITED_KEY);
    await expect(critic({}, sessionId).run).rejects.toThrow(LOGIN_HELP);
  });

  it('a prompt error does not repeat the key', async () => {
    await expect(critic({ GEMINI_API_KEY: SETTINGS_KEY, FAKE_PROMPT_ERROR: '1' }).run).rejects.toThrow('request with *** failed');
  });

  const finishTask = async (s: TestServer, state: string, firehose?: FirehoseClient): Promise<{ id: number; attempt: any }> => {
    const { body: task } = await s.api('POST', '/api/tasks', { harness: 'antigravity', prompt: 'hi' });
    const { body: started } = await s.api('POST', `/api/tasks/${task.id}/run`);
    firehose?.send({ type: 'attempt_log_subscribe', attemptId: started.id, after: 0 });
    await waitFor(async () => (await s.api('GET', `/api/tasks/${task.id}`)).body.state === state || undefined);
    return { id: task.id, attempt: (await s.api('GET', `/api/tasks/${task.id}/attempts/current`)).body };
  };

  it('a Task runs on the settings key, which stays out of logs, events and stored transcripts', async () => {
    vi.stubEnv('GEMINI_API_KEY', INHERITED_KEY);
    server = await startServer(serverConfig({ GEMINI_API_KEY: SETTINGS_KEY }));
    const logs = captureLogs();
    const firehose = await connectFirehose(server);
    await finishTask(server, 'done', firehose);
    await waitFor(async () => JSON.stringify(firehose.messages).includes('login=api-key') || undefined);
    firehose.close();
    vi.restoreAllMocks();
    expect(JSON.stringify(firehose.messages)).toContain('login=api-key keyInEnv=true');
    expect(JSON.stringify(firehose.messages)).not.toContain(SETTINGS_KEY);
    expect(logs()).not.toContain(SETTINGS_KEY);
    expect(filesContaining(server.dataDir, 'login=api-key')).not.toEqual([]);
    expect(filesContaining(server.dataDir, SETTINGS_KEY)).toEqual([]);
  });

  it('a failed Attempt masks the key in its reason, the captured stderr included', async () => {
    server = await startServer(serverConfig({ GEMINI_API_KEY: SETTINGS_KEY, FAKE_PROMPT_ERROR: '1' }));
    const { attempt } = await finishTask(server, 'escalated');
    expect(attempt.reason).toContain('request with *** failed');
    expect(attempt.reason).toContain('using ***');
    expect(filesContaining(server.dataDir, SETTINGS_KEY)).toEqual([]);
  });

  it('an Attempt with no login fails with the login instructions and ignores the inherited key', async () => {
    vi.stubEnv('GEMINI_API_KEY', INHERITED_KEY);
    server = await startServer({ ...serverConfig({}), maxAttempts: 1 });
    const { attempt } = await finishTask(server, 'escalated');
    expect(attempt.state).toBe('failed');
    expect(attempt.reason).toMatch(LOGIN_HELP);
  });

  it('a Conversation with no login tells the operator how to log in', async () => {
    server = await startServer(serverConfig({}));
    const { status, body } = await server.api('POST', '/api/conversations', {});
    expect(status).toBe(409);
    expect(body.error.message).toMatch(LOGIN_HELP);
  });

  it('a Conversation runs on the settings key and stores no trace of it', async () => {
    server = await startServer(serverConfig({ GEMINI_API_KEY: SETTINGS_KEY }));
    const s = server;
    const { body: conversation } = await s.api('POST', '/api/conversations', {});
    await s.api('POST', `/api/conversations/${conversation.id}/turns`, { text: 'hi' });
    const events = await waitFor(async () => {
      const list = (await s.api('GET', `/api/conversations/${conversation.id}/events`)).body.events;
      return list.some((e: any) => e.type === 'lifecycle') ? list : undefined;
    });
    expect(JSON.stringify(events)).toContain('login=api-key keyInEnv=true');
    expect(JSON.stringify(events)).not.toContain(SETTINGS_KEY);
    expect(filesContaining(s.dataDir, SETTINGS_KEY)).toEqual([]);
  });
});
