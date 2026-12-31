import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { baselineConfig, type AppConfig } from '../src/config.js';
import { costOfUsages, pricesForHarness } from '../src/domain/pricing.js';
import { resolveRoute } from '../src/domain/route.js';
import { workspaces } from '../src/db/schema.js';
import { makeSettingsStore, startServer, stubHarness, type TestServer } from './helpers.js';

const REASON = "Model 'stub-lite' is Subagent only: the Claude Harness runs it for its own Subagents, so it cannot be chosen";
const price = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 };

describe('Antigravity Subagent models in the baseline (ADR-0061)', () => {
  const { antigravity } = baselineConfig().harnesses;

  it('lists each Model its Subagent tiers run on, priced and Subagent only', () => {
    expect(antigravity.models.filter((m) => m.subagentOnly).map((m) => [m.id, m.price?.input, m.price?.output, m.price?.cacheRead])).toEqual([
      ['gemini-3.5-flash-lite', 0.3, 2.5, 0.03],
      ['gemini-4-hydrogen-tiered-high', 1.5, 7.5, 0.075],
      ['gemini-4-hydrogen-tiered-xhigh', 1.5, 7.5, 0.075],
      ['gemini-helium-tiered-xhigh', 1.5, 7.5, 0.075],
    ]);
  });

  it('gives an Attempt with a Subagent on one of them a complete Cost', () => {
    const million = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0 };
    const cost = costOfUsages(
      [{
        models: {
          'gemini-4-neon-high': million,
          'gemini-3.5-flash-lite': million,
        },
        totals: { inputTokens: 2_000_000, outputTokens: 2_000_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 0, totalTokens: 6_000_000 },
        toolCalls: {},
        source: 'session-log',
      }],
      pricesForHarness(antigravity),
    );
    expect(cost?.incomplete).toBe(false);
    expect(cost?.byModel['gemini-3.5-flash-lite']).toBeCloseTo(2.83);
    expect(cost?.totalUsd).toBeCloseTo(20.98);
  });
});

describe('choosing a Subagent only Model (ADR-0061)', () => {
  let server: TestServer;
  let workspaceId: number;

  const refused = async (method: string, path: string, body: unknown, field = '') => {
    const res = await server.api(method, path, body);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain(REASON);
    expect(JSON.stringify(res.body)).toContain(field);
  };

  const boot = async () => {
    const stub = stubHarness();
    server = await startServer({
      ...stub,
      harnesses: { claude: { ...stub.harnesses?.claude, models: [{ id: 'stub-model' }, { id: 'stub-lite', price, subagentOnly: true }] } },
    });
    workspaceId = (await server.app.ctx.asyncDb.read((db) => db.select({ id: workspaces.id }).from(workspaces).get()))!.id;
  };
  const close = async () => server.close();

  describe('refusals, which persist nothing', () => {
    beforeAll(boot);
    afterAll(close);

    it('is refused as a Harness default', async () => {
      await refused('PATCH', '/api/config', { harnesses: { claude: { defaultModel: 'stub-lite' } } }, 'harnesses.claude.defaultModel');
    });

    it('is refused when marking the Model that is already the default', async () => {
      const res = await server.api('PATCH', '/api/config', { harnesses: { claude: { models: { 'stub-model': { subagentOnly: true } } } } });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain("Model 'stub-model' is Subagent only");
    });

    it('is refused as the chat model', async () => {
      await refused('PATCH', '/api/config', { chat: { model: 'stub-lite' } }, 'chat.model');
    });

    it('is refused as a global Routing Label, Model Option, Critic and Route Classifier model', async () => {
      await refused('PATCH', '/api/config', { routingLabels: [{ label: 'bulk', harness: 'claude', model: 'stub-lite' }] }, 'routingLabels.0.model');
      await refused('PATCH', '/api/config', { modelOptions: [{ id: 'cheap', harness: 'claude', model: 'stub-lite', description: 'cheap' }] }, 'modelOptions.0.model');
      await refused('PATCH', '/api/config', { verify: { epic: { preMerge: { commands: [], critics: [{ name: 'Safety', harness: 'claude', model: 'stub-lite', prompt: 'review' }] } } } }, 'verify.epic.preMerge.critics.0.model');
      await refused('PATCH', '/api/config', { classifier: { harness: 'claude', model: 'stub-lite' } }, 'classifier.model');
    });

    it('is refused by every Workspace setting that names a Model', async () => {
      const path = `/api/workspaces/${workspaceId}`;
      await refused('PATCH', path, { model: 'stub-lite' }, 'model');
      await refused('PATCH', path, { chatModel: 'stub-lite' }, 'chatModel');
      await refused('PATCH', path, { classifierHarness: 'claude', classifierModel: 'stub-lite' }, 'classifierModel');
      await refused('PATCH', path, { classifierModel: 'stub-lite' }, 'classifierModel');
      await refused('PATCH', path, { routingLabels: [{ kind: 'local', enabled: true, routingLabel: { label: 'bulk', harness: 'claude', model: 'stub-lite' } }] }, 'routingLabels.0.routingLabel.model');
      await refused('PATCH', path, { modelOptions: [{ kind: 'local', enabled: true, modelOption: { id: 'cheap', harness: 'claude', model: 'stub-lite', description: 'cheap' } }] }, 'modelOptions.0.modelOption.model');
    });

    it('is refused as a Conversation model', async () => {
      await refused('POST', '/api/conversations', { harness: 'claude', model: 'stub-lite' });
      expect((await server.api('GET', '/api/conversations')).body.conversations).toEqual([]);
    });

    it.each(['agent', 'critic'])('is refused as a workflow %s step model, at its line', async (uses) => {
      const text = `name: lite\ndescription: d\nsteps:\n  - attempts:\n      max: 1\n      steps:\n        - id: one\n          uses: ${uses}\n          with:\n            prompt: hi\n            harness: claude\n            model: stub-lite\n`;
      const res = await server.api('PUT', '/api/workflows/lite', { text });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain(`12:20 ${REASON}`);
    });

    it('is refused as a workflow step model named without a Harness, when no Harness can be given it', async () => {
      const text = `name: lite\ndescription: d\nsteps:\n  - attempts:\n      max: 1\n      steps:\n        - id: one\n          uses: agent\n          with:\n            prompt: hi\n            model: stub-lite\n`;
      const res = await server.api('PUT', '/api/workflows/lite', { text });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain(`11:20 ${REASON}`);
    });

    it('is refused at run time, for a Model marked after it was chosen', () => {
      const config = server.app.ctx.settingsStore.getGlobal();
      expect(resolveRoute(config, 'claude', 'stub-lite', null)).toMatchObject({ ok: false, reason: `${REASON}.`, cause: undefined });
      expect(resolveRoute(config, 'claude', 'stub-model', null)).toMatchObject({ ok: true });
    });
  });

  describe('around saves that persist', () => {
    beforeEach(boot);
    afterEach(close);

    it('is refused when a Workspace changes Harness under a Model it already names', async () => {
      const path = `/api/workspaces/${workspaceId}`;
      expect((await server.api('PATCH', path, { harness: 'codex', model: 'stub-lite' })).status).toBe(200);
      await refused('PATCH', path, { harness: 'claude' }, 'model');
    });

    it('is refused as a Task model on create and update', async () => {
      await refused('POST', '/api/tasks', { prompt: 'x', state: 'draft', harness: 'claude', model: 'stub-lite' });
      await refused('POST', '/api/tasks', { prompt: 'x', state: 'draft', model: 'stub-lite' });
      const { body: task } = await server.api('POST', '/api/tasks', { prompt: 'x', state: 'draft' });
      await refused('PATCH', `/api/tasks/${task.id}`, { model: 'stub-lite' });
      expect((await server.api('GET', `/api/tasks/${task.id}`)).body.model).toBe('stub-model');
    });

    it('keeps the marker, set or cleared, across a full save', async () => {
      const marker = async () => ((await server.api('GET', '/api/config')).body as AppConfig).harnesses.antigravity.models.find((m) => m.id === 'gemini-3.5-flash-lite');
      const save = async (subagentOnly: boolean | undefined) => {
        const config = (await server.api('GET', '/api/config')).body as AppConfig;
        config.harnesses.antigravity.models = config.harnesses.antigravity.models.map(({ subagentOnly: old, ...m }) => {
          const next = m.id === 'gemini-3.5-flash-lite' ? subagentOnly : old;
          return next === undefined ? m : { ...m, subagentOnly: next };
        });
        expect((await server.api('PUT', '/api/config', config)).status).toBe(200);
      };
      expect((await marker())?.subagentOnly).toBe(true);
      await save(undefined);
      expect(await marker()).not.toHaveProperty('subagentOnly');
      expect((await server.api('PATCH', '/api/config', { harnesses: { antigravity: { defaultModel: 'gemini-3.5-flash-lite' } } })).status).toBe(200);
      await server.api('PATCH', '/api/config', { harnesses: { antigravity: { defaultModel: 'gemini-4-neon-high' } } });
      await save(true);
      expect((await marker())?.subagentOnly).toBe(true);
    });
  });
});

it('loads settings that chose a Model before the baseline marked it, and refuses it on the next save', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harmonic-subagent-only-'));
  try {
    const id = 'gemini-3.5-flash-lite';
    writeFileSync(join(dir, 'settings.yaml'), stringify({
      global: {
        harnesses: { antigravity: { defaultModel: id } },
        chat: { harness: 'antigravity', model: id },
        modelOptions: [{ id: 'cheap', harness: 'antigravity', model: id, description: 'cheap' }],
      },
      workspaces: {},
    }));
    const store = await makeSettingsStore(dir);
    expect(store.getGlobal().chat.model).toBe(id);
    await expect(store.updateGlobal({ name: 'x' })).rejects.toThrow(/Subagent only/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
