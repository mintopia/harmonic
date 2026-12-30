import { afterEach, describe, expect, it, beforeAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { copyFileSync, readFileSync, readdirSync, writeFileSync, existsSync, mkdirSync, readlinkSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { settings, tasks } from '../src/db/schema.js';
import { baselineConfig, mergeConfig } from '../src/config.js';
import { parseLegacyGlobal } from '../src/domain/legacy-execution-settings.js';
import { NO_RETIRED, retiredWorkspaceKey } from '../src/domain/retired-settings.js';
import { splitLegacyConfig, type LegacyConfigOverrides } from './helpers/legacy-settings.js';
import { parseWorkflow } from '../src/domain/workflow.js';
import { planSettingsMigration, SETTINGS_MIGRATION_MARKER, UnconvertibleSettingError } from '../src/domain/settings-workflow-migration.js';
import { SettingsStore } from '../src/server/settings-store.js';
import { createTempDirTracker } from './helpers/upgrade-fixture.js';
import { EDITED_GLOBAL, EDITED_RETIRED_GLOBAL, FIXTURE_WORKSPACES, migrate, openHarness, seedOldSettings, treeOf, type Harness, type Seed } from './helpers/settings-migration-fixture.js';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { logFilePath } from '../src/daemon.js';

const { tempDir, cleanupAll } = createTempDirTracker();
const open: Harness[] = [];

afterEach(async () => {
  for (const harness of open.splice(0)) await harness.db.close();
  cleanupAll();
});

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/settings-workflow-migration/${name}`, import.meta.url), 'utf8');

async function boot(seed: Seed, extra: Parameters<typeof openHarness>[1] = {}): Promise<Harness> {
  const dir = tempDir('harmonic-settings-migration-');
  await seedOldSettings(dir, seed);
  const harness = await openHarness(dir, extra);
  open.push(harness);
  return harness;
}

const markerRow = (harness: Harness) => harness.db.read((d) => d.select().from(settings).where(eq(settings.key, SETTINGS_MIGRATION_MARKER)).get());

describe('settings to workflows migration', () => {
  it('turns default settings into a Migrated (global) workflow that is the global default', async () => {
    const harness = await boot({});

    await migrate(harness);

    expect(readFileSync(join(harness.dir, 'workflows', 'migrated-global.yaml'), 'utf8')).toBe(fixture('default-migrated-global.yaml'));
    expect(harness.settings.getGlobal().defaults.workflow).toBe('migrated-global');
  });

  it('writes workflow and prompt files matching the fixtures for edited global settings and Workspace overrides', async () => {
    const harness = await boot({ global: EDITED_GLOBAL, retiredGlobal: EDITED_RETIRED_GLOBAL, workspaces: FIXTURE_WORKSPACES });

    await migrate(harness);

    const workflows = readdirSync(join(harness.dir, 'workflows')).filter((f) => f.startsWith('migrated-') && f.endsWith('.yaml'));
    expect(workflows).toEqual(['migrated-alpha-app.yaml', 'migrated-beta-service.yaml', 'migrated-global.yaml']);
    for (const file of workflows) expect(readFileSync(join(harness.dir, 'workflows', file), 'utf8')).toBe(fixture(`edited-${file}`));
    const prompts = Object.fromEntries(readdirSync(join(harness.dir, 'prompts')).sort().map((f) => [f.replace(/\.json$/, ''), JSON.parse(readFileSync(join(harness.dir, 'prompts', f), 'utf8')) as unknown]));
    expect(prompts).toEqual(JSON.parse(fixture('edited-prompts.json')));
  });

  it('defaults a Workspace to its own workflow only when its overrides change something', async () => {
    const harness = await boot({ global: EDITED_GLOBAL, retiredGlobal: EDITED_RETIRED_GLOBAL, workspaces: FIXTURE_WORKSPACES });

    await migrate(harness);

    const [alpha, plain, beta] = (await harness.workspaceService.list()).map((w) => harness.settings.getOverrides(w.id).workflow);
    expect([alpha, plain, beta]).toEqual(['migrated-alpha-app', null, 'migrated-beta-service']);
    expect(await markerRow(harness)).toMatchObject({ value: 'done' });
  });

  it('leaves the old execution keys, global and per-Workspace, in settings.yaml after the migration writes its defaults', async () => {
    const harness = await boot({ global: EDITED_GLOBAL, workspaces: FIXTURE_WORKSPACES });
    const [alphaId, , betaId] = (await harness.workspaceService.list()).map((w) => w.id);
    const before = parse(readFileSync(join(harness.dir, 'settings.yaml'), 'utf8')) as { global: any; workspaces: Record<string, any> };

    await migrate(harness);

    const after = parse(readFileSync(join(harness.dir, 'settings.yaml'), 'utf8')) as { global: any; workspaces: Record<string, any> };
    expect(after.global.defaults.workflow).toBe('migrated-global');
    expect(after.workspaces[String(alphaId)].workflow).toBe('migrated-alpha-app');
    expect(after.global.drive).toMatchObject({ continueAttempts: 4, mergeFate: 'auto-merge' });
    expect(after.global.verify.task).toEqual(before.global.verify.task);
    expect(after.workspaces[String(alphaId)].driveMergeFate).toBe('artifact');
    expect(after.workspaces[String(betaId)].taskPreMergeCommands).toEqual(before.workspaces[String(betaId)].taskPreMergeCommands);
    expect(after.workspaces[String(betaId)].taskPreMergeCritics).toEqual(before.workspaces[String(betaId)].taskPreMergeCritics);
  });

  it('is a no-op the second time, even with the done-marker gone', async () => {
    const harness = await boot({ global: EDITED_GLOBAL, retiredGlobal: EDITED_RETIRED_GLOBAL, workspaces: FIXTURE_WORKSPACES });
    await migrate(harness);
    const first = treeOf(harness.dir);

    await migrate(harness);
    expect(treeOf(harness.dir)).toEqual(first);

    await harness.db.write((d) => d.delete(settings).where(eq(settings.key, SETTINGS_MIGRATION_MARKER)).run());
    await migrate(harness);
    expect(treeOf(harness.dir)).toEqual(first);
  });

  it('converges when a crash follows the second Workspace and the migration runs again', async () => {
    const seed = { global: EDITED_GLOBAL, retiredGlobal: EDITED_RETIRED_GLOBAL, workspaces: [...FIXTURE_WORKSPACES, { name: 'Gamma', overrides: { maxAttempts: 4 } }] };
    const clean = await boot(seed);
    await migrate(clean);

    let seen = 0;
    const crashing = await boot(seed, {
      onWorkspaceDefaultWritten: async () => {
        if (++seen === 2) throw new Error('crash after the second Workspace');
      },
    });
    await expect(migrate(crashing)).rejects.toThrow('crash after the second Workspace');
    expect(await markerRow(crashing)).toBeUndefined();
    expect(crashing.settings.getOverrides(1).workflow).toBe('migrated-alpha-app');
    expect(crashing.settings.getOverrides(4).workflow).toBeNull();

    const rebooted = await openHarness(crashing.dir);
    open.push(rebooted);
    await migrate(rebooted);

    expect(rebooted.settings.getOverrides(4).workflow).toBe('migrated-gamma');
    expect(await markerRow(rebooted)).toMatchObject({ value: 'done' });
    const normalise = (tree: Record<string, string>) => Object.fromEntries(Object.entries(tree).filter(([path]) => path !== 'settings.yaml'));
    expect(normalise(treeOf(crashing.dir))).toEqual(normalise(treeOf(clean.dir)));
    expect(parse(treeOf(crashing.dir)['settings.yaml']!)).toEqual(parse(treeOf(clean.dir)['settings.yaml']!));
  });

  it('yields to the event loop across 500 Workspaces: a timer scheduled first fires before the migration finishes', async () => {
    const harness = await boot({ workspaces: Array.from({ length: 500 }, (_, i) => ({ name: `Workspace ${i}`, overrides: { maxAttempts: 3 + (i % 5) } })) });
    const order: string[] = [];
    setTimeout(() => order.push('timer'), 0);

    await migrate(harness);
    order.push('finished');

    expect(order.indexOf('timer')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('timer')).toBeLessThan(order.indexOf('finished'));
    expect(readdirSync(join(harness.dir, 'workflows')).filter((f) => f.startsWith('migrated-') && f.endsWith('.yaml'))).toHaveLength(501);
  }, 60_000);

  it('leaves every old settings.yaml key byte-identical', async () => {
    const harness = await boot({ global: { ...EDITED_GLOBAL, defaults: { priority: 'high' } }, retiredGlobal: EDITED_RETIRED_GLOBAL, workspaces: FIXTURE_WORKSPACES });
    const before = readFileSync(join(harness.dir, 'settings.yaml'), 'utf8');

    await migrate(harness);

    const after = readFileSync(join(harness.dir, 'settings.yaml'), 'utf8');
    expect(after).not.toBe(before);
    expect(after.split('\n').filter((line) => !/^\s+workflow: migrated-/.test(line)).join('\n')).toBe(before);
  });

  it('does not rewrite a hand-formatted settings.yaml when a boot changes nothing', async () => {
    const dir = tempDir('harmonic-settings-bytes-');
    const text = '# kept by the operator\nglobal:\n    maxAttempts: 3   # three tries\nworkspaces: {}\n';
    writeFileSync(join(dir, 'settings.yaml'), text);

    await SettingsStore.create(dir);

    expect(readFileSync(join(dir, 'settings.yaml'), 'utf8')).toBe(text);
  });

  it('pins in-flight Tickets to the migrated workflow of their Workspace and leaves ready ones unpinned', async () => {
    const harness = await boot({ workspaces: [{ name: 'Alpha App', overrides: { maxAttempts: 5 } }, { name: 'Plain' }] });
    const [alphaId, plainId] = (await harness.workspaceService.list()).map((w) => w.id);
    const make = async (workspaceId: number | undefined, state: 'ready' | 'working' | 'paused') => {
      const task = await harness.tasks.create({ prompt: `${state} in ${workspaceId}`, workspaceId, state: 'ready' });
      await harness.db.write((d) => d.update(tasks).set({ state }).where(eq(tasks.id, task.id)).run());
      return task.id;
    };
    const alphaWorking = await make(alphaId, 'working');
    const plainPaused = await make(plainId, 'paused');
    const alphaReady = await make(alphaId, 'ready');

    await migrate(harness);

    expect(await harness.tasks.get(alphaWorking)).toMatchObject({ workflowRef: 'migrated-alpha-app@1', workflowChosen: 'workspace', workflowVars: { maxAttempts: 5 } });
    expect(await harness.tasks.get(plainPaused)).toMatchObject({ workflowRef: 'migrated-global@1', workflowChosen: 'global', workflowVars: { maxAttempts: 2 } });
    expect((await harness.tasks.get(alphaReady)).workflowRef).toBeNull();
  });

  describe('Merge Fate and post-merge steps', () => {
    const planned = async (patch: LegacyConfigOverrides) => {
      const { config, legacy } = splitLegacyConfig(patch);
      const plan = await planSettingsMigration({ config: mergeConfig(baselineConfig(), config), legacy: { global: parseLegacyGlobal(legacy), workspaces: new Map() }, retired: NO_RETIRED, workspaces: [], promptText: () => undefined });
      return parseWorkflow(plan.workflows[0]!.text);
    };

    it('open-PR ends with open-pr and keeps the branch: no cleanup, no ticket close', async () => {
      const workflow = await planned({ drive: { mergeFate: 'open-PR' } });

      expect(workflow.steps.map((step) => step.id)).toEqual(['rebase', 'build', 'open-pr']);
      expect(workflow.cleanup).toBeUndefined();
    });

    it('runs post-merge Critics after the post-merge check', async () => {
      const critic = { id: 'critic-post', name: 'Post', harness: 'claude' as const, model: 'claude-sonnet-5-5', timeoutSeconds: 300, issuePrompt: 'Review it.', noIssuePrompt: 'Review it.' };
      const command = { id: 'cmd-post', command: 'npm', args: ['test'], env: {}, timeoutSeconds: 600 };

      const workflow = await planned({ verify: { task: { postMerge: { commands: [command], critics: [critic] } } } });

      expect(workflow.steps.map((step) => step.id)).toEqual(['rebase', 'build', 'merge', 'post-merge-check', 'post-critic-1', 'close-ticket']);
    });
  });

  describe('a setting that cannot convert', () => {
    const expectNothingWritten = async (harness: Harness, before: Record<string, string>) => {
      expect(treeOf(harness.dir)).toEqual(before);
      expect(await markerRow(harness)).toBeUndefined();
    };

    it('refuses with an error naming maxAttempts and writes nothing', async () => {
      const harness = await boot({ global: { maxAttempts: 25 }, workspaces: FIXTURE_WORKSPACES });
      const before = treeOf(harness.dir);

      const failure = await migrate(harness).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(UnconvertibleSettingError);
      expect((failure as Error).message).toContain('maxAttempts');
      await expectNothingWritten(harness, before);
    });

    it('names the Workspace and the setting when only a Workspace override is unconvertible, and still writes nothing', async () => {
      const slow = { id: 'cmd-slow', command: 'make', args: ['slow'], env: {}, timeoutSeconds: 30 };
      const harness = await boot({ workspaces: [{ name: 'Fine', overrides: { maxAttempts: 4 } }, { name: 'Slow', overrides: { taskPreMergeCommands: [{ kind: 'local', enabled: true, command: slow }] } }] });
      const before = treeOf(harness.dir);

      const failure = await migrate(harness).catch((error: unknown) => error);

      expect((failure as Error).message).toContain('Workspace "Slow"');
      expect((failure as Error).message).toContain('verify.task.preMerge.commands[0].timeoutSeconds');
      await expectNothingWritten(harness, before);
    });

    it('names the Workspace and the key when it overrides an engine prompt that no migrated prompt carries', async () => {
      const harness = await boot({ workspaces: [{ name: 'Peers', retired: { peerLine: 'Peers differ here.' } }] });
      const before = treeOf(harness.dir);

      const failure = await migrate(harness).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(UnconvertibleSettingError);
      expect((failure as Error).message).toContain(`Workspace "Peers" ${retiredWorkspaceKey('peerLine')}`);
      await expectNothingWritten(harness, before);
    });

    it('migrates a Workspace self-heal override into that Workspace workflow', async () => {
      const harness = await boot({ workspaces: [{ name: 'Heal', retired: { selfHeal: 'Retry {attempt}: {reason} {output}' } }] });

      await migrate(harness);

      expect(readFileSync(join(harness.dir, 'prompts', 'migrated-w1-selfHeal.json'), 'utf8')).toContain('Retry {attempt}');
      expect(harness.settings.getOverrides(1).workflow).toBe('migrated-heal');
    });

    it('refuses prompt text that a workflow would evaluate', async () => {
      const harness = await boot({ global: { drive: { prompt: 'Resolve ${{ secrets.TOKEN }}' } } });

      const before = treeOf(harness.dir);

      await expect(migrate(harness)).rejects.toThrow(/drivePrompt/);
      await expectNothingWritten(harness, before);
    });
  });
});

describe('settings migration in a built Harmonic process', () => {
  const { tempDir, cleanupAll } = createTempDirTracker();
  afterEach(cleanupAll);

  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const builtCli = join(repoRoot, 'dist', 'cli.js');
  const relauncherPath = fileURLToPath(new URL('../src/upgrade/relauncher.ts', import.meta.url));
  const guardSourcePath = fileURLToPath(new URL('../src/upgrade/boot-guard.cjs', import.meta.url));

  const UNCONVERTIBLE_SETTINGS = 'global:\n  maxAttempts: 25\nworkspaces: {}\n';

  beforeAll(() => {
    execFileSync('npx', ['tsc', '-p', 'tsconfig.json'], { cwd: repoRoot, stdio: 'ignore' });
    mkdirSync(join(repoRoot, 'dist', 'upgrade'), { recursive: true });
    for (const asset of ['baseline.yaml', 'upgrade/boot-guard.cjs', 'upgrade/startup-watcher.cjs']) {
      copyFileSync(join(repoRoot, 'src', asset), join(repoRoot, 'dist', asset));
    }
  }, 180_000);

  interface Finished {
    code: number | null;
    output: string;
  }

  function runBuilt(dataDir: string): Promise<Finished> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [builtCli, 'serve', '--data-dir', dataDir, '--port', '0', '--host', '127.0.0.1'], { cwd: repoRoot, stdio: 'pipe' });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      child.on('exit', (code) => resolve({ code, output }));
    });
  }

  function runRelauncher(dataDir: string): Promise<number | null> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ['--import', 'tsx', relauncherPath, dataDir, JSON.stringify(['--data-dir', dataDir])], {
        stdio: 'pipe',
        env: { ...process.env, HARMONIC_RELAUNCHER_POLL_MS: '10' },
      });
      child.on('exit', (code) => resolve(code));
    });
  }

  async function waitFor(check: () => boolean, timeoutMs: number): Promise<void> {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  describe('settings to workflows migration in a built Harmonic process', () => {
    it('refuses to start on an unconvertible setting: exits non-zero, names it, writes no workflow or prompt files', async () => {
      const dataDir = tempDir('harmonic-migration-refuse-');
      writeFileSync(join(dataDir, 'settings.yaml'), UNCONVERTIBLE_SETTINGS);

      const { code, output } = await runBuilt(dataDir);

      expect(code).not.toBe(0);
      expect(output).toContain('Cannot migrate setting maxAttempts');
      expect(readdirSync(join(dataDir, 'workflows')).filter((f) => f.startsWith('migrated-'))).toEqual([]);
      expect(existsSync(join(dataDir, 'prompts'))).toBe(false);
      expect(readFileSync(join(dataDir, 'settings.yaml'), 'utf8')).toBe(UNCONVERTIBLE_SETTINGS);
    }, 60_000);

    it('rolls the ADR-0042 staged layout back to the previous release when the new release refuses to start', async () => {
      const dataDir = tempDir('harmonic-migration-rollback-');
      const appDir = join(dataDir, 'app');
      const v1Marker = join(dataDir, 'v1-marker.txt');
      mkdirSync(join(appDir, 'versions', '1.0.0', 'dist'), { recursive: true });
      mkdirSync(join(appDir, 'versions', '2.0.0'), { recursive: true });
      writeFileSync(join(appDir, 'versions', '1.0.0', 'dist', 'cli.js'), `require('node:fs').writeFileSync(${JSON.stringify(v1Marker)}, 'v1-running'); process.exit(0);`);
      symlinkSync(join(repoRoot, 'dist'), join(appDir, 'versions', '2.0.0', 'dist'));
      symlinkSync('versions/2.0.0', join(appDir, 'current'));
      writeFileSync(join(appDir, 'boot-guard.cjs'), readFileSync(guardSourcePath, 'utf8'));
      writeFileSync(join(appDir, 'pre-2.0.0.db'), '');
      writeFileSync(join(appDir, 'pending.json'), JSON.stringify({ version: '2.0.0', previous: '1.0.0', snapshot: join(appDir, 'pre-2.0.0.db'), boots: 2 }));
      writeFileSync(join(dataDir, 'settings.yaml'), UNCONVERTIBLE_SETTINGS);

      const exitCode = await runRelauncher(dataDir);

      expect(exitCode).toBe(0);
      expect(readlinkSync(join(appDir, 'current'))).toBe('versions/1.0.0');
      expect(existsSync(join(appDir, 'rollback.json'))).toBe(true);
      expect(existsSync(join(appDir, 'pending.json'))).toBe(false);
      await waitFor(() => existsSync(v1Marker), 5_000);
      expect(readFileSync(v1Marker, 'utf8')).toBe('v1-running');
      expect(readFileSync(logFilePath(dataDir), 'utf8')).toContain('Cannot migrate setting maxAttempts');
      expect(readdirSync(join(dataDir, 'workflows')).filter((f) => f.startsWith('migrated-'))).toEqual([]);
      expect(readFileSync(join(dataDir, 'settings.yaml'), 'utf8')).toBe(UNCONVERTIBLE_SETTINGS);
    }, 120_000);
  });
});
