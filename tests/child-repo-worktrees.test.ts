import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verificationCommandSchema } from '../src/config.js';
import { cancelRunningTasks, startServer, stubHarness, waitFor, type TestServer } from './helpers.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const commitFile = (dir: string, file: string, content: string): string => {
  writeFileSync(join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `write ${file}`);
  return git(dir, 'rev-parse', 'HEAD');
};

const initRepo = (dir: string, branch: string): void => {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  commitFile(dir, 'shared.txt', `${branch}\n`);
};

const CHILDREN = { api: 'services/api', web: 'services/web' } as const;

const branches = (dir: string): string[] => git(dir, 'branch', '--format=%(refname:short)').split('\n').sort();
const worktreeCount = (dir: string): number => git(dir, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length;

describe('worktree-mode Tasks get a worktree of every Child Repo (#1050)', () => {
  let server: TestServer;
  let home: string;
  let api: string;
  let web: string;
  let workspaceId: number;

  const treeOf = (id: number): string => {
    const entry = git(home, 'worktree', 'list', '--porcelain').split('\n').find((line) => line.startsWith('worktree ') && line.endsWith(`/task-${id}`));
    if (!entry) throw new Error(`task ${id} has no worktree`);
    return entry.slice('worktree '.length);
  };

  const create = async (scenario: Record<string, unknown>): Promise<number> => {
    const created = await server.api('POST', '/api/tasks', { prompt: JSON.stringify(scenario), isolationMode: 'worktree' });
    expect(created.status).toBe(201);
    return created.body.id;
  };
  const start = async (id: number): Promise<void> => {
    expect((await server.api('POST', `/api/tasks/${id}/run`)).status).toBe(201);
  };
  const run = async (scenario: Record<string, unknown>): Promise<number> => {
    const id = await create(scenario);
    await start(id);
    return id;
  };
  const waitState = (id: number, state: string) =>
    waitFor(async () => {
      const { body } = await server.api('GET', `/api/tasks/${id}`);
      if (body.state === 'escalated' && state !== 'escalated') throw new Error(`escalated: ${body.escalationReason}`);
      return body.state === state ? body : undefined;
    });
  const childCommit = (path: string, file: string, content = 'work\n') => ({
    writeFiles: { [`${path}/${file}`]: content },
    commit: false,
    gitExec: [['-C', path, 'add', '-A'], ['-C', path, '-c', 'user.name=Agent', '-c', 'user.email=agent@example.com', 'commit', '-q', '-m', 'child work']],
  });
  const expectNothingLeft = (id: number, path?: string): void => {
    if (path) expect(existsSync(path)).toBe(false);
    for (const dir of [home, api, web]) {
      expect(branches(dir)).not.toContain(`harmonic/task-${id}`);
      expect(worktreeCount(dir)).toBe(1);
    }
  };
  const expectWholeWorktree = (id: number, path: string): void => {
    for (const [dir, tree] of [[home, path], [api, join(path, CHILDREN.api)], [web, join(path, CHILDREN.web)]] as const) {
      expect(realpathSync(git(tree, 'rev-parse', '--show-toplevel'))).toBe(realpathSync(tree));
      expect(realpathSync(git(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir'))).toBe(realpathSync(join(dir, '.git')));
      expect(git(tree, 'symbolic-ref', '--short', 'HEAD')).toBe(`harmonic/task-${id}`);
      expect(git(tree, 'status', '--porcelain')).toBe('');
      expect(git(dir, 'worktree', 'list', '--porcelain')).not.toMatch(/^(locked|prunable)/m);
      expect(worktreeCount(dir)).toBe(2);
    }
  };

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'harmonic-child-trees-'));
    api = join(home, CHILDREN.api);
    web = join(home, CHILDREN.web);
    initRepo(home, 'main');
    commitFile(home, '.gitignore', '/services/api/\n/services/web/\n');
    initRepo(api, 'trunk');
    initRepo(web, 'stable');
    server = await startServer(stubHarness(), { criticDrive: { run: async () => ({ output: JSON.stringify({ verdict: 'pass', summary: 'fine' }), permissionRequests: [] }) } });
    workspaceId = (await server.app.ctx.workspaces.list())[0]!.id;
    await server.app.ctx.workspaces.update(workspaceId, { workingDir: home, isolationMode: 'worktree' });
    await server.app.ctx.settingsStore.updateGlobal({ maxAttempts: 1 });
    await server.legacy.setWorkspace(workspaceId, { taskPreMergeCommands: null, taskPreMergeCritics: [] });
  });
  afterEach(async () => {
    await cancelRunningTasks(server);
    await server.close();
    rmSync(home, { recursive: true, force: true });
  });

  it('puts every recorded Child Repo at its usual path on harmonic/task-<id>, cut from its own base', async () => {
    const id = await run({ exit: 'hang' });
    await waitFor(async () => ((await server.api('GET', `/api/tasks/${id}/attempts`)).body.attempts.length > 0 ? true : undefined));
    const path = await waitFor(async () => { try { return treeOf(id); } catch { return undefined; } });
    await waitFor(async () => (existsSync(join(path, CHILDREN.web, 'shared.txt')) ? true : undefined));

    expectWholeWorktree(id, path);
    expect(git(join(path, CHILDREN.api), 'rev-parse', 'HEAD')).toBe(git(api, 'rev-parse', 'trunk'));
    expect(git(join(path, CHILDREN.web), 'rev-parse', 'HEAD')).toBe(git(web, 'rev-parse', 'stable'));
    expect((await server.app.ctx.tasks.get(id)).repos).toEqual([
      { path: '.', baseBranch: 'main', baseOid: git(home, 'rev-parse', 'main') },
      { path: CHILDREN.api, baseBranch: 'trunk', baseOid: git(api, 'rev-parse', 'trunk') },
      { path: CHILDREN.web, baseBranch: 'stable', baseOid: git(web, 'rev-parse', 'stable') },
    ]);
    expect(git(api, 'symbolic-ref', '--short', 'HEAD')).toBe('trunk');
  });

  it('runs commands with relative paths between repos, merges Home Repo work, and leaves no worktree or branch in any repo', async () => {
    const command = verificationCommandSchema.parse({ id: 'cross', command: 'sh', args: ['-c', 'cd services/api && test -f ../web/shared.txt && test -f ../../feature.txt'], timeoutSeconds: 30 });
    await server.legacy.setWorkspace(workspaceId, { taskPreMergeCommands: [{ kind: 'local', enabled: true, command }] });
    const id = await run({ writeFiles: { 'feature.txt': 'work\n' } });
    await waitState(id, 'done');

    expect(git(home, 'show', 'main:feature.txt')).toBe('work');
    await waitFor(async () => (branches(web).includes(`harmonic/task-${id}`) || branches(home).includes(`harmonic/task-${id}`) ? undefined : true));
    expectNothingLeft(id);
  });

  it('tells commands which repos changed, before the merge and in the post-merge-check', async () => {
    const print = (id: string, tail: string) => ({ kind: 'local' as const, enabled: true, command: verificationCommandSchema.parse({ id, command: 'sh', args: ['-c', `printf "[%s]" "$HARMONIC_CHANGED_REPOS"; ${tail}`], timeoutSeconds: 30 }) });
    await server.legacy.setWorkspace(workspaceId, {
      taskPreMergeCommands: [print('pre', 'true')],
      taskPostMergeCommands: [print('post', 'test -f feature.txt && test -f services/api/shared.txt && test -f services/web/shared.txt')],
    });
    const id = await run({ writeFiles: { 'feature.txt': 'work\n' } });
    await waitState(id, 'done');

    const { body } = await server.api('GET', `/api/tasks/${id}/workflow-steps`);
    const printed = body.steps.filter((step: { action: string }) => ['run', 'command', 'post-merge-check'].includes(step.action)).map((step: { action: string; outcome: string; outputs: { stdout: string } }) => [step.action, step.outcome, step.outputs.stdout]);
    expect(printed).toEqual([[expect.stringMatching(/^(run|command)$/), 'pass', '[.]'], ['post-merge-check', 'pass', '[.]']]);
    await waitFor(async () => (branches(web).includes(`harmonic/task-${id}`) || branches(home).includes(`harmonic/task-${id}`) ? undefined : true));
    expectNothingLeft(id);
  });

  it('tells the agent every repo, and the Critic which ones changed since their base branch', async () => {
    await server.legacy.setWorkspace(workspaceId, {
      taskPreMergeCritics: [{ kind: 'local', enabled: true, critic: { id: 'critic-test', name: 'Test critic', issuePrompt: 'Review.', noIssuePrompt: 'Review.', harness: 'claude', model: 'stub-model', timeoutSeconds: 300 } }],
    });
    const apiBase = git(api, 'rev-parse', 'trunk');
    const id = await run(childCommit(CHILDREN.api, 'feature.txt'));
    await waitState(id, 'done');

    const { body } = await server.api('GET', `/api/tasks/${id}/workflow-steps`);
    const promptOf = (action: string): string => body.steps.find((step: { action: string }) => step.action === action).resolvedPrompt;
    expect(promptOf('agent')).toContain('- `.` (the Home Repo): base branch `main`\n- `services/api`: base branch `trunk`\n- `services/web`: base branch `stable`');
    const candidate = git(api, 'rev-parse', 'trunk^2');
    expect(promptOf('critic')).toContain(`- \`services/api\`: base branch \`trunk\`, base revision ${apiBase}, candidate revision ${candidate}`);
    expect(promptOf('critic')).toContain('- `services/web`: base branch `stable`, unchanged');
  });

  const bothRepos = () => {
    const child = childCommit(CHILDREN.api, 'feature.txt');
    return {
      ...child,
      writeFiles: { ...child.writeFiles, 'home.txt': 'work\n' },
      gitExec: [...child.gitExec, ['add', '-A'], ['-c', 'user.name=Agent', '-c', 'user.email=agent@example.com', 'commit', '-q', '-m', 'home work']],
    };
  };
  const mergeSteps = async (id: number): Promise<{ repo: string; step: string }[]> => {
    const { body } = await server.api('GET', `/api/tasks/${id}/timeline`);
    return body.events
      .filter((event: { kind: string; data: { payload?: { event?: string } } }) => event.kind === 'lifecycle' && event.data.payload?.event === 'merge-step')
      .map((event: { data: { payload: { repo: string; step: { step: string } } } }) => ({ repo: event.data.payload.repo, step: event.data.payload.step.step }));
  };

  it('merges every changed repo, records each step against its repo, and leaves nothing behind (#1053)', async () => {
    const webBase = git(web, 'rev-parse', 'stable');
    const id = await run(bothRepos());
    await waitState(id, 'done');

    expect(git(home, 'show', 'main:home.txt')).toBe('work');
    expect(git(api, 'show', 'trunk:feature.txt')).toBe('work');
    expect(git(web, 'rev-parse', 'stable')).toBe(webBase);
    const steps = await mergeSteps(id);
    expect(steps.filter(({ step }) => step === 'merged').map(({ repo }) => repo)).toEqual(['.', CHILDREN.api]);
    await waitFor(async () => (branches(home).includes(`harmonic/task-${id}`) ? undefined : true));
    expectNothingLeft(id);
  });

  it('escalates listing what merged after an interrupted publish, and a retry finishes the rest (#1053)', async () => {
    const lock = join(api, '.git/refs/heads/trunk.lock');
    writeFileSync(lock, '');
    const id = await run(bothRepos());
    const { escalationReason } = await waitState(id, 'escalated');

    expect(escalationReason).toContain('Merged: Home Repo (into main). Not merged: Child Repo services/api (into trunk).');
    const homeMerge = git(home, 'rev-parse', 'main');
    expect(git(home, 'show', 'main:home.txt')).toBe('work');

    rmSync(lock);
    expect((await server.api('POST', `/api/tasks/${id}/retry`, { guidance: 'finish the merge', startNow: true })).status).toBe(200);
    await waitState(id, 'done');

    expect(git(api, 'show', 'trunk:feature.txt')).toBe('work');
    expect(git(home, 'rev-parse', 'main')).toBe(homeMerge);
    const { repoDiffs } = (await server.app.ctx.attempts.listForTask(id)).at(-1)!;
    expect(repoDiffs!.map(({ path, stat }) => [path, stat?.trim()])).toEqual([['.', '1\t0\thome.txt'], [CHILDREN.api, '1\t0\tfeature.txt'], [CHILDREN.web, '']]);
  });
});
