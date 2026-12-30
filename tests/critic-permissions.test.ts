import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAcpCriticDrive, type CriticDriveRequest } from '../src/verification/critic.js';
import { testSpawnProcessGroup } from './helpers.js';

const AGENT = resolve(import.meta.dirname, 'fixtures/permission-acp-agent.mjs');

const replyTo = async (kind: string, mode: Pick<CriticDriveRequest, 'readOnly' | 'denyPermissions'>): Promise<unknown> => {
  const result = await createAcpCriticDrive(testSpawnProcessGroup).run({
    harness: { command: process.execPath, args: [AGENT, kind], env: {}, models: [{ id: 'm' }], defaultModel: 'm', cacheWarmSeconds: 300 },
    harnessId: 'antigravity',
    model: 'm',
    cwd: process.cwd(),
    prompt: 'review',
    timeoutMs: 10_000,
    ...mode,
  });
  return JSON.parse(result.output);
};

describe('Critic permission replies on the wire', () => {
  it.each([
    ['grants a command to a read-only Critic', 'execute', { readOnly: true }, { outcome: 'selected', optionId: 'allow' }],
    ['refuses an edit to a read-only Critic', 'edit', { readOnly: true }, { outcome: 'selected', optionId: 'deny' }],
    ['refuses a read when permissions are denied', 'read', { denyPermissions: true }, { outcome: 'selected', optionId: 'deny' }],
    ['grants any request otherwise', 'edit', {}, { outcome: 'selected', optionId: 'allow' }],
    ['cancels a malformed request', 'malformed', { readOnly: true }, { outcome: 'cancelled' }],
  ])('%s', async (_name, kind, mode, outcome) => {
    expect(await replyTo(kind, mode)).toEqual({ outcome });
  });
});
