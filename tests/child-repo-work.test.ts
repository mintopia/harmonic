import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baselineConfig, verificationCommandSchema } from '../src/config.js';
import { openAsyncDb, type AsyncDbHandle } from '../src/db/async.js';
import { AttemptStore } from '../src/domain/attempts.js';
import { TaskService } from '../src/domain/tasks.js';
import { WorkflowStepRunStore } from '../src/domain/workflow-step-runs.js';
import { bundledEnginePrompts } from '../src/domain/bundled-prompts.js';
import { resolveRoute } from '../src/domain/route.js';
import { createChildProcessSpawn } from '../src/verification/command-verifier.js';
import type { CriticDriveRequest, CriticHarnessDrive } from '../src/verification/critic.js';
import type { MergeCoordinator } from '../src/execution/merge-coordinator.js';
import { TurnCompletion } from '../src/execution/turn-completion.js';
import { WorkspaceProvisioner } from '../src/execution/workspace-provisioner.js';
import { SessionStore } from '../src/domain/sessions.js';
import { ONLY_THE_AGENT_COMMITS, UNCOMMITTED_AFTER_AGENT, WorkflowEngine } from '../src/execution/workflow-engine.js';
import { allWorkspaces, cancelRunningTasks, inBlock, makeSettingsStore, seedWorkspace, startServer, stubHarness, testSpawnProcessGroup, waitFor, type TestServer } from './helpers.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' }).trim();

const initRepo = (dir: string, branch: string): void => {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  git(dir, 'commit', '-q', '--allow-empty', '-m', `initial ${branch}`);
};

interface Fixture {
  home: string;
  children: Record<'api' | 'web' | 'cache' | 'scratch', string>;
}

const makeFixture = (withChildren: boolean): Fixture => {
  const home = mkdtempSync(join(tmpdir(), 'harmonic-child-work-'));
  const children = { api: join(home, 'services/api'), web: join(home, 'services/web'), cache: join(home, 'services/cache'), scratch: join(home, 'services/scratch') };
  initRepo(home, 'main');
  if (withChildren) {
    writeFileSync(join(home, '.gitignore'), '/services/api/\n/services/web/\n/services/cache/\n');
    git(home, 'add', '.gitignore');
    git(home, 'commit', '-q', '-m', 'ignore the children');
    initRepo(children.api, 'trunk');
    initRepo(children.web, 'stable');
    initRepo(children.cache, 'cache-main');
  }
  return { home, children };
};

const waitState = (server: TestServer, id: number, state: string) =>
  waitFor(async () => {
    const { body } = await server.api('GET', `/api/tasks/${id}`);
    if (body.state === 'escalated' && state !== 'escalated') throw new Error(`escalated: ${body.escalationReason}`);
    return body.state === state ? body : undefined;
  });

const recordedPrompts = async (server: TestServer, id: number, action: 'agent' | 'critic'): Promise<string[]> => {
  const { body } = await server.api('GET', `/api/tasks/${id}/workflow-steps`);
  return body.steps.filter((step: { action: string }) => step.action === action).map((step: { resolvedPrompt: string }) => step.resolvedPrompt);
};

describe('direct-mode Tasks count work in Child Repos (#1048)', () => {
  let server: TestServer;
  let fixture: Fixture;
  let workspaceId: number;
  let criticPrompts: string[];

  const criticDrive: CriticHarnessDrive = {
    run: async (req: CriticDriveRequest) => {
      criticPrompts.push(req.prompt);
      return { output: JSON.stringify({ verdict: 'pass', summary: 'fine' }), permissionRequests: [] };
    },
  };
  const critics = [{ kind: 'local' as const, enabled: true, critic: { id: 'critic-test', name: 'Test critic', issuePrompt: 'Review.', noIssuePrompt: 'Review the Task change.', harness: 'claude' as const, model: 'stub-model', timeoutSeconds: 300 } }];

  const boot = async (withChildren: boolean, extra: Parameters<typeof server.legacy.setWorkspace>[1] = {}) => {
    fixture = makeFixture(withChildren);
    criticPrompts = [];
    server = await startServer(stubHarness(), { criticDrive });
    workspaceId = (await server.app.ctx.workspaces.list())[0]!.id;
    await server.app.ctx.workspaces.update(workspaceId, { workingDir: fixture.home, isolationMode: 'direct' });
    await server.app.ctx.settingsStore.updateGlobal({ maxAttempts: 1 });
    await server.legacy.setWorkspace(workspaceId, { taskPreMergeCommands: null, taskPreMergeCritics: [], ...extra });
  };

  const run = async (scenario: Record<string, unknown>): Promise<number> => {
    const created = await server.api('POST', '/api/tasks', { prompt: JSON.stringify(scenario), isolationMode: 'direct' });
    expect(created.status).toBe(201);
    expect((await server.api('POST', `/api/tasks/${created.body.id}/run`)).status).toBe(201);
    return created.body.id;
  };
  const childCommit = (path: string, file: string) => ({
    writeFiles: { [`${path}/${file}`]: 'work\n' },
    commit: false,
    gitExec: [['-C', path, 'add', '-A'], ['-C', path, '-c', 'user.name=Agent', '-c', 'user.email=agent@example.com', 'commit', '-q', '-m', 'child work']],
  });

  afterEach(async () => {
    await cancelRunningTasks(server);
    await server.close();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  describe('with Child Repos', () => {
    beforeEach(() => boot(true));

    it('records the Home Repo then the switched-on usable Child Repos, and keeps the record when one is switched off', async () => {
      initRepo(fixture.children.scratch, 'scratch-main');
      await server.api('PATCH', `/api/workspaces/${workspaceId}`, { disabledChildRepos: ['services/cache'] });
      const id = await run({ exit: 'hang' });
      await waitState(server, id, 'working');

      const expected = [
        { path: '.', baseBranch: 'main', baseOid: git(fixture.home, 'rev-parse', 'HEAD') },
        { path: 'services/api', baseBranch: 'trunk', baseOid: git(fixture.children.api, 'rev-parse', 'HEAD') },
        { path: 'services/web', baseBranch: 'stable', baseOid: git(fixture.children.web, 'rev-parse', 'HEAD') },
      ];
      expect((await server.app.ctx.tasks.get(id))!.repos).toEqual(expected);

      await server.api('PATCH', `/api/workspaces/${workspaceId}`, { disabledChildRepos: ['services/cache', 'services/api'] });
      expect((await server.app.ctx.tasks.get(id))!.repos).toEqual(expected);
      expect((await server.api('GET', `/api/tasks/${id}`)).body).not.toHaveProperty('repos');
    });

    it('finishes a Task that commits only in a Child Repo, with a candidate while the Home Repo HEAD is unchanged', async () => {
      const homeHead = git(fixture.home, 'rev-parse', 'HEAD');
      const id = await run(childCommit('services/api', 'feature.txt'));
      await waitState(server, id, 'done');

      const attempt = (await server.api('GET', `/api/tasks/${id}/attempts/current`)).body;
      expect(attempt.verifiedHeadOid).toMatch(/^[0-9a-f]{40}$/);
      expect(attempt.verifiedHeadOid).toBe(git(fixture.home, 'rev-parse', 'HEAD'));
      expect(git(fixture.home, 'rev-parse', 'HEAD')).toBe(homeHead);
      expect(git(fixture.children.api, 'log', '-1', '--format=%s')).toBe('child work');
    });

    it('fails with UNCOMMITTED_AFTER_AGENT when a Child Repo is left dirty and nudges are exhausted', async () => {
      const id = await run({ writeFiles: { 'services/api/dirty.txt': 'left\n' }, commit: false });
      const task = await waitState(server, id, 'escalated');
      expect(task.escalationReason).toContain(UNCOMMITTED_AFTER_AGENT);
      expect(git(fixture.children.api, 'status', '--porcelain')).toContain('dirty.txt');
    });

    it('fails a verify command that commits in a Child Repo, naming the Child Repo', async () => {
      const command = verificationCommandSchema.parse({
        id: 'sneaky',
        command: 'sh',
        args: ['-c', 'git -C services/api -c user.name=T -c user.email=t@example.com commit --allow-empty -q -m sneaky'],
        timeoutSeconds: 30,
      });
      await server.legacy.setWorkspace(workspaceId, { taskPreMergeCommands: [{ kind: 'local', enabled: true, command }] });
      const id = await run(childCommit('services/web', 'feature.txt'));
      await waitState(server, id, 'escalated');

      const { body } = await server.api('GET', `/api/tasks/${id}/workflow-steps`);
      const failed = body.steps.find((step: { outcome: string | null }) => step.outcome === 'fail');
      expect(failed.summary.startsWith(ONLY_THE_AGENT_COMMITS)).toBe(true);
      expect(failed.summary).toContain('services/api');
    });

    it('shows the Critic each changed repo with its base branch, base oid and candidate oid, and marks the rest unchanged', async () => {
      await server.legacy.setWorkspace(workspaceId, { taskPreMergeCritics: critics });
      const apiBase = git(fixture.children.api, 'rev-parse', 'HEAD');
      const id = await run(childCommit('services/api', 'feature.txt'));
      await waitState(server, id, 'done');

      const prompt = criticPrompts.join('\n');
      expect(prompt).toContain('services/api');
      expect(prompt).toContain('trunk');
      expect(prompt).toContain(apiBase);
      expect(prompt).toContain(git(fixture.children.api, 'rev-parse', 'HEAD'));
      expect(prompt).toContain('- `services/web`: base branch `stable`, unchanged');
      expect(prompt).not.toContain(git(fixture.children.web, 'rev-parse', 'HEAD'));
      expect(prompt).not.toContain('Commit your work');
      expect(await recordedPrompts(server, id, 'critic')).toEqual(criticPrompts);
    });

    it('tells the agent every repo with its base branch and to commit in each one it changes, and records that text', async () => {
      const id = await run(childCommit('services/api', 'feature.txt'));
      await waitState(server, id, 'done');

      const [prompt] = await recordedPrompts(server, id, 'agent');
      expect(prompt).toContain('- `.` (the Home Repo): base branch `main`\n- `services/api`: base branch `trunk`\n- `services/cache`: base branch `cache-main`\n- `services/web`: base branch `stable`');
      expect(prompt).toContain('each is a separate git repository');
      expect(prompt).toContain('Commit your work in every repository you change');
    });

    it('sends the operator\'s edited text instead of the bundled entries', async () => {
      await server.legacy.setWorkspace(workspaceId, { taskPreMergeCritics: critics });
      await server.api('POST', '/api/prompts', { code: 'childRepos-edited', description: 'mine', text: '## Repositories\nMY REPOS\n{repos}' });
      await server.api('POST', '/api/prompts', { code: 'criticChildRepos-edited', description: 'mine', text: 'JUDGE REPOS\n{repos}' });
      const id = await run(childCommit('services/api', 'feature.txt'));
      await waitState(server, id, 'done');

      const [prompt] = await recordedPrompts(server, id, 'agent');
      expect(prompt).toContain('MY REPOS\n- `.` (the Home Repo): base branch `main`');
      expect(prompt).not.toContain('Commit your work in every repository you change');
      expect(criticPrompts.join('\n')).toContain('JUDGE REPOS\n- `.` (the Home Repo): base branch `main`, unchanged');
    });

    describe('changed files by repo (#1049)', () => {
      const commitInBoth = {
        writeFiles: { 'README.md': 'home\n', 'services/api/README.md': 'api one\napi two\n' },
        commit: false,
        gitExec: ['.', 'services/api'].flatMap((path) => [['-C', path, 'add', 'README.md'], ['-C', path, '-c', 'user.name=Agent', '-c', 'user.email=agent@example.com', 'commit', '-q', '-m', 'work']]),
      };
      const bothChanged = [
        { path: '.', baseBranch: 'main', stat: '1\t0\tREADME.md' },
        { path: 'services/api', baseBranch: 'trunk', stat: '2\t0\tREADME.md' },
        { path: 'services/cache', baseBranch: 'cache-main', stat: '' },
        { path: 'services/web', baseBranch: 'stable', stat: '' },
      ];
      const diffOf = async (id: number) => {
        const attempt = (await server.api('GET', `/api/tasks/${id}/attempts/current`)).body;
        const [summary, files] = await Promise.all([server.api('GET', `/api/attempts/${attempt.id}/diff`), server.api('GET', `/api/attempts/${attempt.id}/diff/files`)]);
        return { attempt, repos: summary.body.repos, files: files.body.files as { repo: string; path: string; additions: number; lines: { text: string }[] }[] };
      };

      it('reports each repo with paths relative to it, and keeps same-path files apart', async () => {
        const id = await run(commitInBoth);
        const task = await waitState(server, id, 'done');
        expect(task.repoDiffs).toEqual(bothChanged);

        const { repos, files } = await diffOf(id);
        expect(repos).toEqual(bothChanged);
        expect(files.map(({ repo, path, additions }) => ({ repo, path, additions }))).toEqual([
          { repo: '.', path: 'README.md', additions: 1 },
          { repo: 'services/api', path: 'README.md', additions: 2 },
        ]);
        expect(files[1]!.lines.map((line) => line.text)).toContain('api two');
      });

      it('keeps a finished Task\'s diff when the live checkouts move on', async () => {
        const id = await run(commitInBoth);
        await waitState(server, id, 'done');
        writeFileSync(join(fixture.children.api, 'README.md'), 'someone else\n');
        git(fixture.children.api, 'commit', '-qam', 'later work');

        const { repos, files } = await diffOf(id);
        expect(repos).toEqual(bothChanged);
        expect(files[1]!.additions).toBe(2);
      });

      it('shows uncommitted work in a Child Repo while the Task runs', async () => {
        writeFileSync(join(fixture.children.api, 'tracked.txt'), 'before\n');
        git(fixture.children.api, 'add', '-A');
        git(fixture.children.api, 'commit', '-qm', 'tracked');
        const id = await run({ exit: 'hang' });
        await waitState(server, id, 'working');
        writeFileSync(join(fixture.children.api, 'tracked.txt'), 'before\nafter\n');

        const { repos, files } = await diffOf(id);
        expect(repos[1]).toEqual({ path: 'services/api', baseBranch: 'trunk', stat: '1\t0\ttracked.txt' });
        expect(files.map(({ repo, path }) => ({ repo, path }))).toEqual([{ repo: 'services/api', path: 'tracked.txt' }]);
      });

      it('reports a Child Repo that went missing as unreadable and still shows the others', async () => {
        const id = await run({ exit: 'hang' });
        await waitState(server, id, 'working');
        rmSync(fixture.children.web, { recursive: true, force: true });

        const { repos } = await diffOf(id);
        expect(repos.map(({ path, stat }: { path: string; stat: string | null }) => [path, stat])).toEqual([['.', ''], ['services/api', ''], ['services/cache', ''], ['services/web', null]]);
      });

      it('counts the first commits of a Child Repo that had none when the Task started', async () => {
        const fresh = fixture.children.cache;
        rmSync(fresh, { recursive: true, force: true });
        mkdirSync(fresh, { recursive: true });
        git(fresh, 'init', '-q', '-b', 'cache-main');
        const id = await run(childCommit('services/cache', 'first.txt'));
        const task = await waitState(server, id, 'done');
        expect(task.repoDiffs[2]).toEqual({ path: 'services/cache', baseBranch: 'cache-main', stat: '1\t0\tfirst.txt' });
        expect((await diffOf(id)).files.map((file) => file.path)).toEqual(['first.txt']);
      });

      it('archives each repo\'s revisions and diff, and exports them', async () => {
        git(fixture.children.api, 'remote', 'add', 'origin', 'https://user:secret@example.com/team/api.git');
        const apiBase = git(fixture.children.api, 'rev-parse', 'HEAD');
        const id = await run(commitInBoth);
        await waitState(server, id, 'done');

        const task = (await server.app.ctx.tasks.get(id))!;
        const attemptDir = join((await server.app.ctx.archive.existingDir(task))!, 'attempts', '1');
        const recorded = JSON.parse(readFileSync(join(attemptDir, 'repos.json'), 'utf8'));
        const apiHead = git(fixture.children.api, 'rev-parse', 'HEAD');
        expect(recorded[1]).toEqual({ path: 'services/api', baseBranch: 'trunk', baseOid: apiBase, headOid: apiHead, stat: '2\t0\tREADME.md', diff: expect.any(String) });
        expect(recorded[2]).toMatchObject({ path: 'services/cache', stat: '', diff: null });
        expect(readFileSync(join(attemptDir, recorded[0].diff), 'utf8')).toContain('+home');
        expect(readFileSync(join(attemptDir, recorded[1].diff), 'utf8')).toContain('+api two');

        const exports = mkdtempSync(join(tmpdir(), 'harmonic-child-export-'));
        try {
          await server.app.ctx.settingsStore.updateGlobal({ export: { enabled: true, directory: { path: exports } } });
          const outcomes = await server.app.ctx.exporter.run(task, 'done');
          const tarball = outcomes![0]!.file!;
          const entry = (name: string) => execFileSync('tar', ['-xzOf', tarball, name], { encoding: 'utf8' });
          expect(entry(`attempts/1/${recorded[1].diff}`)).toContain('+api two');
          expect(JSON.parse(entry('manifest.json')).git.repos[1]).toEqual({ path: 'services/api', remoteUrl: 'https://example.com/team/api.git', baseBranch: 'trunk', startCommit: apiBase, endCommit: apiHead });
        } finally {
          rmSync(exports, { recursive: true, force: true });
        }
      });
    });
  });

  describe('without Child Repos', () => {
    beforeEach(() => boot(false, { taskPreMergeCritics: critics }));

    it('records only the Home Repo and leaves the Critic prompt free of any repo section', async () => {
      const base = git(fixture.home, 'rev-parse', 'HEAD');
      const id = await run({ writeFiles: { 'feature.txt': 'work\n' } });
      await waitState(server, id, 'done');

      expect((await server.app.ctx.tasks.get(id))!.repos).toEqual([{ path: '.', baseBranch: 'main', baseOid: base }]);
      const attempt = (await server.api('GET', `/api/tasks/${id}/attempts/current`)).body;
      expect(attempt.verifiedHeadOid).toBe(git(fixture.home, 'rev-parse', 'HEAD'));
      expect(attempt.verifiedHeadOid).not.toBe(base);
      expect((await server.api('GET', `/api/tasks/${id}`)).body).toMatchObject({ stat: null, repoDiffs: null });
      expect((await server.api('GET', `/api/attempts/${attempt.id}/diff`)).body).toEqual({ branch: null, baseBranch: null, stat: null, repos: null });
      expect((await server.api('GET', `/api/attempts/${attempt.id}/diff/files`)).body.files).toEqual([]);
      const prompt = criticPrompts.join('\n');
      expect(prompt).not.toMatch(/Child Repo/i);
      expect(prompt).not.toContain('separate git repositor');
      expect((await recordedPrompts(server, id, 'agent')).join('\n')).not.toContain('separate git repositor');
      expect(prompt).not.toContain(base);
    });
  });
});

describe('Child Repo work across turns', () => {
  let dir: string;
  let fixture: Fixture;
  let db: AsyncDbHandle;
  let tasks: TaskService;
  let attempts: AttemptStore;
  let prompts: string[];
  let failures: string[];

  const config = () => ({
    ...baselineConfig(),
    harnesses: { claude: { command: 'unused', args: [], env: {}, models: [{ id: 'stub-model' }], defaultModel: 'stub-model', cacheWarmSeconds: 300 } },
  }) as unknown as ReturnType<typeof baselineConfig>;

  const engine = (commitOnNudge: boolean): WorkflowEngine =>
    new WorkflowEngine({
      library: { getVersion: async (name, version) => ({ name, description: '', subject: 'ticket' as const, text: `name: flow\ndescription: test\nsteps:\n${inBlock('  - id: build\n    uses: agent\n    with:\n      prompt: go\n      continueAttempts: 1\n', 1)}`, version }) },
      stepRuns: new WorkflowStepRunStore(db),
      spawn: createChildProcessSpawn(testSpawnProcessGroup),
      secrets: async () => ({}),
      cwdFor: () => fixture.home,
      baseBranchFor: async () => 'main',
      agent: {
        drive: {
          run: async (req) => {
            prompts.push(req.prompt);
            if (prompts.length === 1) writeFileSync(join(fixture.children.api, 'late.txt'), 'x\n');
            else if (commitOnNudge) { git(fixture.children.api, 'add', '-A'); git(fixture.children.api, 'commit', '-q', '-m', 'after nudge'); }
            return { output: '', permissionRequests: [], sessionId: 's1' };
          },
        },
        getConfig: config,
        prompts: bundledEnginePrompts,
        route: async () => resolveRoute(config(), 'claude', 'stub-model', null),
        resolveOption: async () => { throw new Error('no option'); },
        resolvePrompt: async (text) => text,
        promptFields: async (task) => ({ taskId: String(task.id), skill: '/implement', ref: '', url: '', title: task.prompt, description: '' }),
      },
      escalate: async (_task, _run, reason) => { failures.push(reason); },
      complete: async () => undefined,
    });

  const start = async () => {
    const created = await tasks.create({ prompt: 'p', workflow: 'flow' });
    const task = await tasks.pinWorkflow(created.id, 'flow@1', 'explicit');
    const repos = [
      { path: '.', baseBranch: 'main', baseOid: git(fixture.home, 'rev-parse', 'HEAD') },
      { path: 'services/api', baseBranch: 'trunk', baseOid: git(fixture.children.api, 'rev-parse', 'HEAD') },
    ];
    return { task: { ...task, repos }, attempt: await attempts.create(task.id) };
  };

  beforeEach(async () => {
    fixture = makeFixture(true);
    dir = mkdtempSync(join(tmpdir(), 'harmonic-child-nudge-'));
    db = await openAsyncDb(dir);
    await seedWorkspace(db, fixture.home);
    tasks = new TaskService(db, () => baselineConfig(), allWorkspaces(db, await makeSettingsStore(dir)));
    attempts = new AttemptStore(db);
    prompts = [];
    failures = [];
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it('keeps the candidate for a Child Repo commit made before the Task was paused', async () => {
    const { task, attempt } = await start();
    const provisioner = new WorkspaceProvisioner({
      attempts,
      sessionStore: new SessionStore(db),
      mergeCoordinator: {} as MergeCoordinator,
      spawnProcessGroup: testSpawnProcessGroup,
      autoDrive: undefined,
      sessionRetirement: undefined,
      events: {},
      worktreesDir: join(dir, 'worktrees'),
    });
    git(fixture.children.api, 'commit', '-q', '--allow-empty', '-m', 'before the pause');

    const workspace = await provisioner.prepareWorkspace({ ...task, isolationMode: 'direct' }, attempt, true);
    await new TurnCompletion({ attempts }).stampVerifiedHead({ run: attempt, workspace });

    expect((await attempts.get(attempt.id)).verifiedHeadOid).toBe(git(fixture.home, 'rev-parse', 'HEAD'));
  });

  it('names the dirty Child Repo in the nudge, and passes once the agent commits there', async () => {
    const { task, attempt } = await start();
    await engine(true).run(task, attempt);

    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toMatch(/^go\n\n## Repositories\n/);
    const [step] = await new WorkflowStepRunStore(db).listForTask(task.id);
    expect(step!.resolvedPrompt).toBe(prompts[0]);
    expect(prompts[1]).toContain('services/api');
    expect(git(fixture.children.api, 'status', '--porcelain')).toBe('');
    expect(failures).toEqual([]);
  });

  it('fails with UNCOMMITTED_AFTER_AGENT when the agent ignores the nudge', async () => {
    const { task, attempt } = await start();
    await engine(false).run(task, attempt);

    const [step] = await new WorkflowStepRunStore(db).listForTask(task.id);
    expect(step!.outcome).toBe('fail');
    expect(step!.summary!.startsWith(UNCOMMITTED_AFTER_AGENT)).toBe(true);
  });
});
