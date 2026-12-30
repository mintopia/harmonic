import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackerRef } from '../src/tracker/adapter.js';
import { cancelRunningTasks, inBlock, startServer, stubHarness, waitFor, type TestServer } from './helpers.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const API = 'services/api';
const WEB = 'services/web';
const EPIC = 'epic/0';
const EPIC_REF = trackerRef('0');

const scenario = (writes: Record<string, string>): string => {
  const repos = [...new Set(Object.keys(writes).map((file) => file.split('/').slice(0, 2).join('/')))];
  return JSON.stringify({
    writeFiles: writes,
    commit: false,
    gitExec: repos.flatMap((repo) => [['-C', repo, 'add', '-A'], ['-C', repo, '-c', 'user.name=Agent', '-c', 'user.email=agent@example.com', 'commit', '-q', '-m', `agent work in ${repo}`]]),
  });
};

const TASK_SCENARIO = scenario({ [`${API}/task-api.txt`]: 'task api\n', [`${WEB}/task-web.txt`]: 'task web\n' });

const taskWorkflow = (visited: string): string => `name: standalone
description: test
steps:
${inBlock(`  - id: build
    uses: agent
    with:
      prompt: implement-native
  - id: verify
    run: ${JSON.stringify(`for repo in $HARMONIC_CHANGED_REPOS; do (cd "$repo" && echo "$repo" >> ${visited} && test -f task-\${repo##*/}.txt) || exit 1; done`)}
`)}  - id: merge
    uses: merge
cleanup:
  - id: cleanup
    uses: cleanup
`;

const MEMBER_WORKFLOW = `name: member
description: test
vars:
  api: '${scenario({ [`${API}/api.txt`]: 'api\n' })}'
  web: '${scenario({ [`${WEB}/web.txt`]: 'web\n' })}'
steps:
${inBlock(`  - id: build
    uses: agent
    with:
      prompt: "\${{ ticket.title == 'Api member' && vars.api || vars.web }}"
`)}  - id: merge
    uses: merge
cleanup:
  - id: cleanup
    uses: cleanup
`;

const EPIC_WORKFLOW = `name: whole
description: test
subject: epic
steps:
  - attempts:
      max: 1
      steps:
        - id: verify
          run: ${JSON.stringify(`test -f ${API}/api.txt && test -f ${WEB}/web.txt`)}
  - id: merge
    uses: merge
cleanup:
  - id: cleanup
    uses: cleanup
`;

describe('a Home Repo with Child Repos on different base branches (#1062)', () => {
  let server: TestServer;
  let root: string;
  let home: string;
  let workspaceId: number;

  const children = { [API]: { branch: 'trunk' }, [WEB]: { branch: 'stable' } } as const;
  const childPaths = [API, WEB] as const;
  const dirOf = (repo: string): string => join(home, repo);
  const allRepos = (): string[] => [home, dirOf(API), dirOf(WEB)];
  const tip = (dir: string, ref = 'HEAD'): string => git(dir, 'rev-parse', ref);
  const firstParentLog = (dir: string, branch: string): string[] => git(dir, 'log', '--first-parent', '--format=%H', branch).split('\n');
  const parents = (dir: string, ref: string): string[] => git(dir, 'log', '-1', '--format=%P', ref).split(' ');
  const branchNames = (dir: string): string[] => git(dir, 'branch', '--format=%(refname:short)').split('\n').sort();
  const worktreeCount = (dir: string): number => git(dir, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length ?? 0;
  const isCleaned = (): boolean =>
    allRepos().every((dir) => worktreeCount(dir) === 1 && branchNames(dir).every((name) => !name.startsWith('harmonic/') && !name.startsWith('epic/')));
  const expectOnlyBase = async (): Promise<void> => {
    await waitFor(async () => (isCleaned() ? true : undefined));
    for (const dir of allRepos()) expect(worktreeCount(dir)).toBe(1);
  };

  const cloneChild = (repo: string, branch: string): void => {
    const seed = join(root, `seed-${branch}`);
    const origin = join(root, `origin-${branch}.git`);
    mkdirSync(seed);
    git(seed, 'init', '-q', '-b', branch);
    writeFileSync(join(seed, 'shared.txt'), `${branch}\n`);
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', `initial ${branch}`);
    git(root, 'clone', '-q', '--bare', seed, origin);
    mkdirSync(join(home, repo, '..'), { recursive: true });
    git(root, 'clone', '-q', '--branch', branch, origin, join(home, repo));
  };

  const memberId = async (title: string): Promise<number> => {
    const task = (await server.app.ctx.tasks.list({ workspaceId })).find(({ trackerTitle }) => trackerTitle === title);
    if (!task) throw new Error(`no Task for ${title}`);
    return task.id;
  };
  const runAndWaitDone = async (id: number): Promise<void> => {
    const started = await server.api('POST', `/api/tasks/${id}/run`);
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    await waitFor(async () => {
      const task = await server.app.ctx.tasks.get(id);
      if (task.state === 'escalated') throw new Error(`escalated: ${task.escalationReason}`);
      return task.state === 'done' ? true : undefined;
    });
  };
  const epic = async () => (await server.app.ctx.epicService.epicDetail(workspaceId, EPIC_REF))!;

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'harmonic-home-flow-')));
    home = join(root, 'home');
    mkdirSync(join(home, 'docs/agents'), { recursive: true });
    mkdirSync(join(home, 'tickets/issues'), { recursive: true });
    git(home, 'init', '-q', '-b', 'main');
    writeFileSync(join(home, 'docs/agents/issue-tracker.md'), '# Issue tracker: local-markdown\nPath: tickets\n');
    writeFileSync(join(home, 'tickets/spec.md'), '# Whole thing\n\nBoth members work together.\n');
    writeFileSync(join(home, 'tickets/issues/01-api.md'), '# 01 — Api member\n**Status:** ready-for-agent\n');
    writeFileSync(join(home, 'tickets/issues/02-web.md'), '# 02 — Web member\n**Status:** ready-for-agent\n');
    writeFileSync(join(home, '.gitignore'), `/${API}/\n/${WEB}/\n`);
    git(home, 'add', '-A');
    git(home, 'commit', '-q', '-m', 'initial main');
    for (const repo of childPaths) cloneChild(repo, children[repo].branch);

    server = await startServer(stubHarness());
    workspaceId = (await server.app.ctx.workspaces.list())[0]!.id;
    for (const [name, text] of [['member', MEMBER_WORKFLOW], ['whole', EPIC_WORKFLOW], ['standalone', taskWorkflow(join(root, 'visited.txt'))]] as const) {
      const saved = await server.api('PUT', `/api/workflows/${name}`, { text });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    }
    await server.app.ctx.workspaces.update(workspaceId, { workingDir: home, isolationMode: 'worktree', workflow: 'standalone', epicWorkflow: 'whole', trackerEnabled: false, trackerPollIntervalSeconds: 3600 });
  });
  afterEach(async () => {
    await cancelRunningTasks(server);
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('merges a Task into both Child Repos, then an Epic on top of it, leaving each repo with the right history', async () => {
    const base = { home: tip(home), [API]: tip(dirOf(API)), [WEB]: tip(dirOf(WEB)) };

    const created = await server.api('POST', '/api/tasks', { prompt: TASK_SCENARIO, isolationMode: 'worktree' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    await runAndWaitDone(created.body.id);

    expect(readFileSync(join(root, 'visited.txt'), 'utf8').trim().split('\n').sort()).toEqual([API, WEB]);
    const taskMerge: Record<string, string> = {};
    for (const repo of childPaths) {
      const dir = dirOf(repo);
      const branch = children[repo].branch;
      taskMerge[repo] = tip(dir, branch);
      const [first, second, ...rest] = parents(dir, branch);
      expect(first).toBe(base[repo]);
      expect(rest).toEqual([]);
      expect(git(dir, 'log', '-1', '--format=%s', second!)).toBe(`agent work in ${repo}`);
      expect(parents(dir, second!)).toEqual([base[repo]]);
      expect(readFileSync(join(dir, `task-${repo.split('/')[1]}.txt`), 'utf8')).toBe(`task ${repo.split('/')[1]}\n`);
      expect(git(dir, 'branch', '--show-current')).toBe(branch);
      expect(git(dir, 'status', '--porcelain')).toBe('');
    }
    expect(tip(home)).toBe(base.home);
    expect(git(home, 'branch', '--show-current')).toBe('main');
    expect(git(home, 'status', '--porcelain')).toBe('');
    await expectOnlyBase();

    await server.app.ctx.workspaces.update(workspaceId, { workflow: 'member', trackerEnabled: true });
    await server.app.ctx.trackerManager.sync();
    await server.app.ctx.trackerManager.pollNow(workspaceId);
    await server.app.ctx.trackerManager.reconcileEpics();

    expect(tip(home, EPIC)).toBe(base.home);
    for (const repo of childPaths) expect(tip(dirOf(repo), EPIC)).toBe(taskMerge[repo]);

    await runAndWaitDone(await memberId('Api member'));
    await runAndWaitDone(await memberId('Web member'));
    await server.app.ctx.trackerManager.reconcileEpics();
    await waitFor(async () => {
      const detail = await epic();
      if (detail.integrate.held) throw new Error(`held: ${JSON.stringify(detail.integrate.held)}`);
      return detail.state === 'integrated' ? true : undefined;
    });
    // The Epic settles before its spec is closed, which is a separate commit on main.
    await waitFor(async () => tip(home) !== base.home);

    const memberFile = { [API]: 'api.txt', [WEB]: 'web.txt' };
    for (const repo of childPaths) {
      const dir = dirOf(repo);
      const branch = children[repo].branch;
      const history = firstParentLog(dir, branch);
      expect(history).toHaveLength(3);
      expect(history[1]).toBe(taskMerge[repo]);
      expect(history[2]).toBe(base[repo]);
      expect(parents(dir, history[0]!)[0]).toBe(taskMerge[repo]);
      expect(parents(dir, history[0]!)).toHaveLength(2);
      expect(readFileSync(join(dir, memberFile[repo]), 'utf8')).toBe(`${memberFile[repo].split('.')[0]}\n`);
      expect(existsSync(join(dir, `task-${repo.split('/')[1]}.txt`))).toBe(true);
      expect(git(dir, 'branch', '--show-current')).toBe(branch);
      expect(git(dir, 'status', '--porcelain')).toBe('');
    }
    expect(firstParentLog(home, 'main')).toEqual([tip(home), base.home]);
    expect(git(home, 'diff', '--name-only', base.home, 'main')).toBe('tickets/spec.md');
    await expectOnlyBase();
  });
});
