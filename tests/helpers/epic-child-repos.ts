import { afterEach, beforeEach, expect, vi, type MockInstance } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CriticDriveRequest } from '../../src/verification/critic.js';
import { logger } from '../../src/logger.js';
import { trackerRef } from '../../src/tracker/adapter.js';
import { cancelRunningTasks, inBlock, startServer, stubHarness, waitFor, type TestServer } from '../helpers.js';

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export const commitFile = (dir: string, file: string, content: string): string => {
  writeFileSync(join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `write ${file}`);
  return git(dir, 'rev-parse', 'HEAD');
};

export const API = 'services/api';
export const WEB = 'services/web';
export const LIB = 'libs/shared';
export const EPIC = 'epic/0';
export const EPIC_REF = trackerRef('0');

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

export const epicWorkflow = (check: string, attempts = 1, postMerge = 'true'): string => `name: whole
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

export const BOTH_MEMBERS = `test -f ${API}/api.txt && test -f ${WEB}/web.txt`;

export let server: TestServer;
export let root: string;
export let home: string;
export let api: string;
export let web: string;
export let lib: string;
export let workspaceId: number;
export let drives: CriticDriveRequest[];
export let errors: MockInstance<typeof logger.error>;
let agentTurn: (req: CriticDriveRequest) => void;

const initRepo = (dir: string, branch: string): void => {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  commitFile(dir, 'shared.txt', `${branch}\n`);
};
export const tip = (dir: string, branch = 'HEAD'): string => git(dir, 'rev-parse', branch);
export const hasEpic = (dir: string): boolean => git(dir, 'branch', '--list', EPIC) !== '';
export const repos = (): string[] => [home, api, web, lib];
export const reconcile = (): Promise<void> => server.app.ctx.trackerManager.reconcileEpics();
export const poll = async (): Promise<void> => {
  await server.app.ctx.trackerManager.pollNow(workspaceId);
  await reconcile();
};
export const memberId = async (title: string): Promise<number> => {
  const task = (await server.app.ctx.tasks.list({ workspaceId })).find(({ trackerTitle }) => trackerTitle === title);
  if (!task) throw new Error(`no Task for ${title}`);
  return task.id;
};
export const runMember = async (title: string): Promise<void> => {
  const id = await memberId(title);
  const started = await server.api('POST', `/api/tasks/${id}/run`);
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  await waitFor(async () => {
    const task = await server.app.ctx.tasks.get(id);
    if (task.state === 'escalated') throw new Error(`escalated: ${task.escalationReason}`);
    return task.state === 'done' ? true : undefined;
  });
};
export const saveEpicWorkflow = async (text: string): Promise<void> => {
  const saved = await server.api('PUT', '/api/workflows/whole', { text });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
};
export const epic = async () => (await server.app.ctx.epicService.epicDetail(workspaceId, EPIC_REF))!;
export const settled = async (): Promise<void> => {
  await waitFor(async () => ((await epic()).integrate.inFlight ? undefined : true));
};
export const integrate = async (): Promise<void> => {
  await reconcile();
  await settled();
};

export const steps = async (name: string): Promise<(string | undefined)[]> =>
  (await epic()).timelineEvents.filter(({ step }) => step.step === name).map(({ step }) => ('repo' in step ? step.repo : undefined));

/** Leaves the state two Member runs would: a commit on each Child Repo's Epic branch and both Tasks done. */
export const finishMembers = async (): Promise<void> => {
  for (const [dir, base, file] of [[api, 'trunk', 'api.txt'], [web, 'stable', 'web.txt']] as const) {
    git(dir, 'switch', '-q', EPIC);
    commitFile(dir, file, `${file}\n`);
    git(dir, 'switch', '-q', base);
  }
  for (const title of ['Api member', 'Web member']) await server.app.ctx.tasks.setState(await memberId(title), 'done');
};

export const setAgentTurn = (turn: (req: CriticDriveRequest) => void): void => {
  agentTurn = turn;
};

export function useEpicChildRepos(): void {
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
}
