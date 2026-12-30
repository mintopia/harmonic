import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CriticDriveRequest } from '../src/verification/critic.js';
import { logger } from '../src/logger.js';
import { trackerRef } from '../src/tracker/adapter.js';
import { cancelRunningTasks, inBlock, startServer, stubHarness, waitFor, type TestServer } from './helpers.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const commitFile = (dir: string, file: string, content: string): string => {
  writeFileSync(join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `write ${file}`);
  return git(dir, 'rev-parse', 'HEAD');
};

const API = 'services/api';
const WEB = 'services/web';
const LIB = 'libs/shared';
const EPIC = 'epic/0';
const EPIC_REF = trackerRef('0');

const scenario = (repo: string, file: string): string =>
  JSON.stringify({
    writeFiles: { [`${repo}/${file}`]: `${file}\n` },
    commit: false,
    gitExec: [['-C', repo, 'add', '-A'], ['-C', repo, '-c', 'user.name=Agent', '-c', 'user.email=agent@example.com', 'commit', '-q', '-m', `add ${file}`]],
  });

const MEMBER_WORKFLOW = `name: member
description: test
vars:
  api: '${scenario(API, 'api.txt')}'
  web: '${scenario(WEB, 'web.txt')}'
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

const epicWorkflow = (check: string, attempts = 1, postMerge = 'true'): string => `name: whole
description: test
subject: epic
steps:
  - attempts:
      max: ${attempts}
      steps:
        - id: resolve
          if: \${{ attempt.number > 1 }}
          uses: agent
          with:
            prompt: 'fix the Epic'
        - id: verify
          run: ${JSON.stringify(check)}
  - id: merge
    uses: merge
  - id: post-merge-check
    uses: post-merge-check
    with:
      run: ${JSON.stringify(postMerge)}
cleanup:
  - id: cleanup
    uses: cleanup
`;

const BOTH_MEMBERS = `test -f ${API}/api.txt && test -f ${WEB}/web.txt`;

describe('Epics across Child Repos (#1057)', () => {
  let server: TestServer;
  let root: string;
  let home: string;
  let api: string;
  let web: string;
  let lib: string;
  let workspaceId: number;
  let drives: CriticDriveRequest[];
  let errors: MockInstance<typeof logger.error>;
  let agentTurn: (req: CriticDriveRequest) => void;

  const initRepo = (dir: string, branch: string): void => {
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', branch);
    commitFile(dir, 'shared.txt', `${branch}\n`);
  };
  const tip = (dir: string, branch = 'HEAD'): string => git(dir, 'rev-parse', branch);
  const hasEpic = (dir: string): boolean => git(dir, 'branch', '--list', EPIC) !== '';
  const repos = (): string[] => [home, api, web, lib];
  const reconcile = (): Promise<void> => server.app.ctx.trackerManager.reconcileEpics();
  const poll = async (): Promise<void> => {
    await server.app.ctx.trackerManager.pollNow(workspaceId);
    await reconcile();
  };
  const memberId = async (title: string): Promise<number> => {
    const task = (await server.app.ctx.tasks.list({ workspaceId })).find(({ trackerTitle }) => trackerTitle === title);
    if (!task) throw new Error(`no Task for ${title}`);
    return task.id;
  };
  const runMember = async (title: string): Promise<void> => {
    const id = await memberId(title);
    const started = await server.api('POST', `/api/tasks/${id}/run`);
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    await waitFor(async () => {
      const task = await server.app.ctx.tasks.get(id);
      if (task.state === 'escalated') throw new Error(`escalated: ${task.escalationReason}`);
      return task.state === 'done' ? true : undefined;
    });
  };
  const saveEpicWorkflow = async (text: string): Promise<void> => {
    const saved = await server.api('PUT', '/api/workflows/whole', { text });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  };
  const epic = async () => (await server.app.ctx.epicService.epicDetail(workspaceId, EPIC_REF))!;
  const settled = async (): Promise<void> => {
    await waitFor(async () => ((await epic()).integrate.inFlight ? undefined : true));
  };
  const integrate = async (): Promise<void> => {
    await reconcile();
    await settled();
  };
  const steps = async (name: string): Promise<(string | undefined)[]> =>
    (await epic()).timelineEvents.filter(({ step }) => step.step === name).map(({ step }) => ('repo' in step ? step.repo : undefined));

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'harmonic-epic-children-')));
    home = join(root, 'home');
    [api, web, lib] = [join(home, API), join(home, WEB), join(home, LIB)];
    initRepo(home, 'main');
    mkdirSync(join(home, 'docs/agents'), { recursive: true });
    mkdirSync(join(home, 'tickets/issues'), { recursive: true });
    writeFileSync(join(home, 'docs/agents/issue-tracker.md'), '# Issue tracker: local-markdown\nPath: tickets\n');
    writeFileSync(join(home, 'tickets/spec.md'), '# Whole thing\n\nBoth members work together.\n');
    writeFileSync(join(home, 'tickets/issues/01-api.md'), '# 01 — Api member\n**Status:** ready-for-agent\n');
    writeFileSync(join(home, 'tickets/issues/02-web.md'), '# 02 — Web member\n**Status:** ready-for-agent\n');
    commitFile(home, '.gitignore', `/${API}/\n/${WEB}/\n/${LIB}/\n`);
    initRepo(api, 'trunk');
    initRepo(web, 'stable');
    initRepo(lib, 'main');
    drives = [];
    agentTurn = () => undefined;
    errors = vi.spyOn(logger, 'error');
    server = await startServer(stubHarness(), {
      criticDrive: {
        run: async (req) => {
          drives.push(req);
          agentTurn(req);
          return { output: 'ok', permissionRequests: [] };
        },
      },
    });
    workspaceId = (await server.app.ctx.workspaces.list())[0]!.id;
    for (const [name, text] of [['member', MEMBER_WORKFLOW], ['whole', epicWorkflow(BOTH_MEMBERS)]] as const) {
      const saved = await server.api('PUT', `/api/workflows/${name}`, { text });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    }
    await server.app.ctx.workspaces.update(workspaceId, { workingDir: home, isolationMode: 'worktree', workflow: 'member', epicWorkflow: 'whole', trackerEnabled: true, trackerPollIntervalSeconds: 3600 });
    await server.app.ctx.trackerManager.sync();
  });
  afterEach(async () => {
    await cancelRunningTasks(server);
    await server.close();
    errors.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });

  it('cuts the Epic in every repo, merges two Members into different Child Repos, and integrates them together', async () => {
    const bases = { home: tip(home), api: tip(api), web: tip(web), lib: tip(lib) };
    const seen = join(root, 'seen.txt');
    await saveEpicWorkflow(epicWorkflow(`${BOTH_MEMBERS} && printf "[%s]" "$HARMONIC_CHANGED_REPOS" > ${seen}`, 1, BOTH_MEMBERS));
    await poll();
    await poll();

    expect(repos().map((dir) => tip(dir, EPIC))).toEqual(Object.values(bases));
    expect((await steps('branch-created')).sort()).toEqual([LIB, API, WEB, undefined]);

    await runMember('Api member');
    await runMember('Web member');

    expect((await server.app.ctx.tasks.get(await memberId('Api member'))).repos?.map(({ path, baseBranch }) => [path, baseBranch])).toEqual([['.', EPIC], [LIB, EPIC], [API, EPIC], [WEB, EPIC]]);
    expect([tip(api), tip(web), tip(lib)]).toEqual([bases.api, bases.web, bases.lib]);
    expect(git(api, 'show', `${EPIC}:api.txt`)).toBe('api.txt');
    expect(git(web, 'show', `${EPIC}:web.txt`)).toBe('web.txt');
    expect(await server.app.ctx.epicService.epicDiff(workspaceId, EPIC_REF)).toContain(`+++ b/${API}/api.txt`);

    await integrate();

    const integrated = await epic();
    expect(integrated.integrate.held).toBeNull();
    expect(integrated.state).toBe('integrated');
    expect(readFileSync(seen, 'utf8')).toBe(`[${API} ${WEB}]`);
    expect(readFileSync(join(api, 'api.txt'), 'utf8')).toBe('api.txt\n');
    expect(readFileSync(join(web, 'web.txt'), 'utf8')).toBe('web.txt\n');
    expect(git(api, 'log', '-1', '--format=%P', 'trunk').split(' ')[0]).toBe(bases.api);
    expect(git(web, 'log', '-1', '--format=%P', 'stable').split(' ')[0]).toBe(bases.web);
    expect([tip(home, 'main~1'), tip(lib)]).toEqual([bases.home, bases.lib]);
    expect(git(home, 'show', '--format=', '--name-only', 'main')).toBe('tickets/spec.md');
    expect(repos().map(hasEpic)).toEqual([false, false, false, false]);
    expect(await steps('merged')).toEqual([API, WEB]);
    expect((await steps('retired')).sort()).toEqual([LIB, API, WEB, undefined]);
    expect(integrated.mergeSteps.filter(({ step }) => step === 'started')).toHaveLength(2);
    const diff = await server.app.ctx.epicService.epicDiff(workspaceId, EPIC_REF);
    expect(diff).toContain(`+++ b/${API}/api.txt`);
    expect(diff).toContain(`+++ b/${WEB}/web.txt`);
    expect(repos().map((dir) => git(dir, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length)).toEqual([1, 1, 1, 1]);
  });

  it('closes the spec of an integrated Epic with a commit on the base branch (#1071)', async () => {
    await poll();
    await runMember('Api member');
    await runMember('Web member');
    writeFileSync(join(home, 'operator.txt'), 'staged by the operator\n');
    git(home, 'add', 'operator.txt');

    await integrate();

    expect((await epic()).state).toBe('integrated');
    expect(errors.mock.calls.filter(([message]) => String(message).includes('close failed'))).toEqual([]);
    expect(git(home, 'show', 'main:tickets/spec.md')).toBe('# Whole thing\n\nBoth members work together.\n\n**Status:** closed');
    expect(git(home, 'show', '--format=', '--name-only', 'main')).toBe('tickets/spec.md');
    expect(git(home, 'status', '--porcelain')).toBe('A  operator.txt');

    await poll();
    expect((await epic()).state).toBe('integrated');
    expect((await server.app.ctx.epicService.listEpicTickets(workspaceId)).find(({ ref }) => ref === EPIC_REF)?.state).toBe('closed');
  });

  it('leaves an integrated Epic alone when its finished Members are still open in the tracker', async () => {
    await poll();
    await runMember('Api member');
    await runMember('Web member');
    await integrate();
    const diff = await server.app.ctx.epicService.epicDiff(workspaceId, EPIC_REF);

    await integrate();

    expect(await steps('branch-created')).toHaveLength(4);
    expect(repos().map(hasEpic)).toEqual([false, false, false, false]);
    expect(diff).toContain(`+++ b/${API}/api.txt`);
    expect(await server.app.ctx.epicService.epicDiff(workspaceId, EPIC_REF)).toBe(diff);
  });

  it('gives a Child Repo switched on during the Epic its branch then, and leaves one switched off alone', async () => {
    await server.app.ctx.workspaces.update(workspaceId, { disabledChildRepos: [WEB, LIB] });
    await poll();
    expect(repos().map(hasEpic)).toEqual([true, true, false, false]);
    await runMember('Api member');

    await server.app.ctx.workspaces.update(workspaceId, { disabledChildRepos: [LIB] });
    await runMember('Web member');

    expect(git(web, 'show', `${EPIC}:web.txt`)).toBe('web.txt');
    expect(git(web, 'log', '--format=%s', 'stable')).not.toContain('web.txt');
    expect(await steps('branch-created')).toEqual([undefined, API, WEB]);
    await integrate();
    expect((await epic()).state).toBe('integrated');
    expect(existsSync(join(web, 'web.txt'))).toBe(true);
  });

  it('cuts a newly switched-on Child Repo on the next poll even when no Member is waiting to start', async () => {
    await server.app.ctx.workspaces.update(workspaceId, { disabledChildRepos: [WEB, LIB] });
    await poll();
    for (const title of ['Api member', 'Web member']) await server.app.ctx.tasks.setState(await memberId(title), 'escalated');
    await server.app.ctx.workspaces.update(workspaceId, { disabledChildRepos: [LIB] });

    await reconcile();

    expect(repos().map(hasEpic)).toEqual([true, true, true, false]);
  });

  it('refreshes the Epic branch of every repo whose base moved', async () => {
    await poll();
    const moved = commitFile(api, 'later.txt', 'later\n');
    await reconcile();
    expect(tip(api, EPIC)).toBe(moved);
  });

  it('gives each repo its own corrective turn when a refresh conflicts in two of them', async () => {
    await poll();
    for (const [dir, base] of [[api, 'trunk'], [web, 'stable']] as const) {
      git(dir, 'switch', '-q', EPIC);
      commitFile(dir, 'shared.txt', 'epic\n');
      git(dir, 'switch', '-q', base);
      commitFile(dir, 'shared.txt', 'base\n');
    }
    agentTurn = ({ cwd }) => { commitFile(cwd, 'shared.txt', 'resolved\n'); };

    await reconcile();

    await waitFor(async () => (repos().every((dir) => git(dir, 'rev-list', '--count', 'HEAD', '--not', EPIC) === '0') ? true : undefined));
    expect(new Set(drives.map(({ cwd }) => cwd)).size).toBe(2);
    expect([api, web].map((dir) => git(dir, 'show', `${EPIC}:shared.txt`))).toEqual(['resolved', 'resolved']);
  });

  it('runs the Epic resolve agent over every repo and verifies its commit in a Child Repo', async () => {
    await saveEpicWorkflow(epicWorkflow(`${BOTH_MEMBERS} && test -f ${WEB}/fixed.txt`, 2));
    await poll();
    await runMember('Api member');
    await runMember('Web member');
    agentTurn = ({ cwd }) => { commitFile(join(cwd, WEB), 'fixed.txt', 'fixed\n'); };

    await integrate();

    expect((await epic()).integrate.held).toBeNull();
    expect(drives).toHaveLength(1);
    expect(drives[0]!.prompt).toContain(`\`${WEB}\`: base branch \`stable\``);
    expect(readFileSync(join(web, 'fixed.txt'), 'utf8')).toBe('fixed\n');
  });

  it('publishes nothing when one repo conflicts, and integrates every repo on the retry', async () => {
    await server.app.ctx.settingsStore.updateGlobal({ defaults: { conflictResolveTurns: 1 } });
    await poll();
    await runMember('Api member');
    await runMember('Web member');
    git(web, 'switch', '-q', EPIC);
    commitFile(web, 'shared.txt', 'epic\n');
    git(web, 'switch', '-q', 'stable');
    // Moving the base inside the workflow keeps the refresh from meeting the conflict first.
    await saveEpicWorkflow(epicWorkflow(`cd ${web} && if ! grep -q base shared.txt; then echo base > shared.txt && git -c user.name=T -c user.email=t@e.st commit -qam base; fi`));
    const before = [tip(api), tip(home)];

    await integrate();

    expect((await epic()).integrate.held).not.toBeNull();
    expect([tip(api), tip(home)]).toEqual(before);
    expect(repos().map(hasEpic)).toEqual([true, true, true, true]);

    agentTurn = ({ cwd }) => { writeFileSync(join(cwd, 'shared.txt'), 'base\nepic\n'); git(cwd, 'add', '-A'); if (cwd.includes('epic-refresh')) git(cwd, 'commit', '-q', '--no-edit'); };
    await server.app.ctx.epicService.retryEpic(workspaceId, EPIC_REF, 'try again', 'fresh');
    await settled();

    expect((await epic()).state).toBe('integrated');
    expect(existsSync(join(api, 'api.txt'))).toBe(true);
    expect(readFileSync(join(web, 'shared.txt'), 'utf8')).toBe('base\nepic\n');
    expect(repos().map(hasEpic)).toEqual([false, false, false, false]);
  });

  it('merges only the rest after an interrupted publish', async () => {
    await poll();
    await runMember('Api member');
    await runMember('Web member');
    git(api, 'merge', '-q', '--no-ff', '-m', 'published before the crash', EPIC);
    const published = tip(api);

    await integrate();

    expect((await epic()).state).toBe('integrated');
    expect(tip(api)).toBe(published);
    expect(existsSync(join(web, 'web.txt'))).toBe(true);
    expect(repos().map(hasEpic)).toEqual([false, false, false, false]);
    const diff = await server.app.ctx.epicService.epicDiff(workspaceId, EPIC_REF);
    expect(diff).toContain(`+++ b/${API}/api.txt`);
    expect(diff).toContain(`+++ b/${WEB}/web.txt`);
  });

  it('shows every repo in the diff when a crash follows the last publish', async () => {
    await poll();
    await runMember('Api member');
    await runMember('Web member');
    git(home, 'switch', '-q', EPIC);
    commitFile(home, 'home.txt', 'home\n');
    git(home, 'switch', '-q', 'main');
    for (const dir of [home, api, web]) git(dir, 'merge', '-q', '--no-ff', '-m', 'published before the crash', EPIC);

    await integrate();

    expect((await epic()).state).toBe('integrated');
    const diff = await server.app.ctx.epicService.epicDiff(workspaceId, EPIC_REF);
    for (const file of ['home.txt', `${API}/api.txt`, `${WEB}/web.txt`]) expect(diff).toContain(`+++ b/${file}`);
    expect((await steps('merged')).sort()).toEqual([API, WEB, undefined]);
  });

  it('starts the checks from clean worktrees when a crash left dirty ones behind', async () => {
    await poll();
    await runMember('Api member');
    await runMember('Web member');
    const left = join(server.dataDir, 'worktrees', `epic-${workspaceId}-0`);
    git(home, 'worktree', 'add', left, EPIC);
    git(web, 'worktree', 'add', join(left, WEB), EPIC);
    writeFileSync(join(left, WEB, 'half-done.txt'), 'x\n');
    writeFileSync(join(left, WEB, 'shared.txt'), 'x\n');
    await saveEpicWorkflow(epicWorkflow(`${BOTH_MEMBERS} && test ! -e ${WEB}/half-done.txt && grep -q stable ${WEB}/shared.txt`));

    await integrate();

    expect((await epic()).state).toBe('integrated');
  });

  it('holds the Epic for the operator when a Child Repo worktree cannot be added, and recovers on retry', async () => {
    await poll();
    await runMember('Api member');
    await runMember('Web member');
    const ignoreOnEpic = (content: string): void => {
      git(home, 'switch', '-q', EPIC);
      writeFileSync(join(home, '.gitignore'), content);
      git(home, 'commit', '-q', '-m', 'ignore rules', '.gitignore');
      git(home, 'switch', '-q', 'main');
    };
    ignoreOnEpic(`/${API}/\n/${LIB}/\n`);

    await integrate();
    expect((await epic()).integrate.held).not.toBeNull();
    expect(existsSync(join(api, 'api.txt'))).toBe(false);

    ignoreOnEpic(`/${API}/\n/${WEB}/\n/${LIB}/\n`);
    await server.app.ctx.epicService.retryEpic(workspaceId, EPIC_REF, 'try again', 'fresh');
    await settled();
    expect((await epic()).state).toBe('integrated');
  });

  it('waits rather than integrating without a changed Child Repo that is on a detached HEAD', async () => {
    await poll();
    await runMember('Api member');
    await runMember('Web member');
    git(web, 'switch', '-q', '--detach');
    const before = tip(api);

    await integrate();
    expect(tip(api)).toBe(before);
    expect((await epic()).state).not.toBe('integrated');

    git(web, 'switch', '-q', 'stable');
    await integrate();
    expect((await epic()).state).toBe('integrated');
  });

  it('completes an all-direct Epic in place, with no Epic branch in any repo', async () => {
    await server.app.ctx.workspaces.update(workspaceId, { isolationMode: 'direct' });
    await poll();
    for (const title of ['Api member', 'Web member']) await server.app.ctx.tasks.setState(await memberId(title), 'done');
    await integrate();

    expect((await epic()).state).toBe('integrated');
    expect(await steps('completed-in-place')).toHaveLength(1);
    expect(repos().map(hasEpic)).toEqual([false, false, false, false]);
  });
});
