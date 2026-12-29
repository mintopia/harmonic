import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { ConversationDriver, type HarnessSpawnRequest } from '../src/execution/conversation-driver.js';
import { WorkspaceProvisioner } from '../src/execution/workspace-provisioner.js';
import { createAcpCriticDrive } from '../src/verification/critic.js';
import { BackgroundWork } from '../src/error-handling.js';
import type { ConversationStore } from '../src/domain/conversations.js';
import type { ConversationRow, TaskRow } from '../src/db/schema.js';
import type { AppConfig, HarnessConfig } from '../src/config.js';
import type { PodSession } from '../src/execution/pod-session.js';

const FLAG = '--dangerously-skip-permissions';

const harness: HarnessConfig = {
  command: 'agy',
  args: ['acp'],
  env: {},
  models: [{ id: 'gemini-4-neon-high' }],
  defaultModel: 'gemini-4-neon-high',
  cacheWarmSeconds: 300,
};

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  exitCode: number | null = null;
  kill = vi.fn(() => true);
}

describe('Antigravity spawn arguments', () => {
  it('an unattended Attempt spawns agy with the skip-permissions flag after the configured args', () => {
    const spawnProcessGroup = vi.fn(() => new FakeChild() as unknown as ChildProcess);
    const provisioner = new WorkspaceProvisioner({ spawnProcessGroup } as unknown as ConstructorParameters<typeof WorkspaceProvisioner>[0]);
    const task = { id: 7, harness: 'antigravity', model: 'gemini-4-neon-high' } as TaskRow;

    provisioner.spawnHarness(task, harness, '/w', {}, true);

    expect(spawnProcessGroup).toHaveBeenCalledWith('agy', ['acp', FLAG], expect.anything(), 'attempt harness for task 7');
  });

  it('an attended Attempt spawn does not carry the flag', () => {
    const spawnProcessGroup = vi.fn(() => new FakeChild() as unknown as ChildProcess);
    const provisioner = new WorkspaceProvisioner({ spawnProcessGroup } as unknown as ConstructorParameters<typeof WorkspaceProvisioner>[0]);
    const task = { id: 8, harness: 'antigravity', model: 'gemini-4-neon-high' } as TaskRow;

    provisioner.spawnHarness(task, harness, '/w', {}, false);

    expect(spawnProcessGroup).toHaveBeenCalledWith('agy', ['acp'], expect.anything(), 'attempt harness for task 8');
  });

  it('a Conversation spawns agy without the flag', async () => {
    const row = {
      id: 1, title: null, harness: 'antigravity', model: 'gemini-4-neon-high', workingDir: '/work/dir', workspaceId: 1,
      state: 'active', permissionMode: 'ask', sessionId: null, usage: null, contextTokens: null, createdAt: 1, updatedAt: 1, endedAt: null,
    } as ConversationRow;
    const store = { get: vi.fn(async () => row), update: vi.fn(async () => row) } as unknown as ConversationStore;
    const child = new FakeChild();
    const spawn = vi.fn((_req: HarnessSpawnRequest) => {
      child.stdout.end();
      return child as unknown as ChildProcess;
    });
    const driver = new ConversationDriver(store, () => ({ harnesses: { antigravity: harness }, conversationIdleTimeoutMinutes: 0 }) as unknown as AppConfig, {
      fs: { exists: () => true },
      processSpawn: { spawn },
      fireAndForget: new BackgroundWork().fireAndForget,
      timers: { setTimeout: vi.fn(), clearTimeout: vi.fn() },
    });

    await expect(driver.open(row.id)).rejects.toThrow();

    expect(spawn.mock.calls[0]![0].args).toEqual(['acp']);
  });

  it('a local Critic spawns agy without the flag', async () => {
    const spawnProcessGroup = vi.fn(() => {
      throw new Error('stop after spawn');
    });
    const drive = createAcpCriticDrive(spawnProcessGroup);

    await expect(
      drive.run({ harness, harnessId: 'antigravity', model: 'gemini-4-neon-high', cwd: '/w', prompt: 'p', timeoutMs: 1000 }),
    ).rejects.toThrow('stop after spawn');

    expect(spawnProcessGroup).toHaveBeenCalledWith('agy', ['acp'], expect.anything(), 'critic harness antigravity');
  });

  it('a pod Critic spawns agy without the flag', async () => {
    const spawnHarness = vi.fn(async () => {
      throw new Error('stop after spawn');
    });
    const drive = createAcpCriticDrive(vi.fn());

    await expect(
      drive.run({
        harness, harnessId: 'antigravity', model: 'gemini-4-neon-high', cwd: '/w', prompt: 'p', timeoutMs: 1000,
        pod: { spawnHarness, credentialValues: [] } as unknown as PodSession,
      }),
    ).rejects.toThrow('stop after spawn');

    expect(spawnHarness).toHaveBeenCalledWith('agy', ['acp'], { HARMONIC_MODEL: 'gemini-4-neon-high', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  });
});
