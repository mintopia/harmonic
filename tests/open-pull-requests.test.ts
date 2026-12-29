import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baselineConfig } from '../src/config.js';
import { openAsyncDb, type AsyncDbHandle } from '../src/db/async.js';
import type { AttemptRow, TaskRow, WorkspaceRow } from '../src/db/schema.js';
import { AttemptStore } from '../src/domain/attempts.js';
import { SessionStore } from '../src/domain/sessions.js';
import { TaskService } from '../src/domain/tasks.js';
import { WorkflowStepRunStore } from '../src/domain/workflow-step-runs.js';
import { AutoDrive } from '../src/execution/auto-drive.js';
import type { MergeCoordinator } from '../src/execution/merge-coordinator.js';
import { WorkflowEngine } from '../src/execution/workflow-engine.js';
import { WorkspaceProvisioner } from '../src/execution/workspace-provisioner.js';
import type { RepositoryAdapter } from '../src/repository/adapter.js';
import { forgejoRepository } from '../src/repository/forgejo.js';
import { gitRepository } from '../src/repository/git.js';
import { githubRepository } from '../src/repository/github.js';
import { trackerRef, type WorkspaceTrackerSettings } from '../src/tracker/adapter.js';
import { createChildProcessSpawn } from '../src/verification/command-verifier.js';
import { fakeForgejo, type FakeForgejo } from './helpers/fake-forgejo.js';
import { allWorkspaces, makeSettingsStore, seedWorkspace, testSpawnProcessGroup } from './helpers.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const commitFile = (dir: string, file: string, content = 'work\n'): string => {
  writeFileSync(join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `write ${file}`);
  return git(dir, 'rev-parse', 'HEAD');
};

interface FakeGh {
  prs: Array<{ url: string; head: string; base: string; body: string; open: boolean }>;
  refuse: string | null;
  run: (args: string[], cwd: string) => Promise<string>;
}

function fakeGh(): FakeGh {
  const gh: FakeGh = {
    prs: [],
    refuse: null,
    run: async (args) => {
      const flag = (name: string): string => args[args.indexOf(name) + 1]!;
      const command = args.slice(0, 2).join(' ');
      if (command === 'pr list') {
        const found = gh.prs.filter((pr) => pr.open && pr.head === flag('--head') && pr.base === flag('--base'));
        return JSON.stringify(found.map(({ url, body }) => ({ url, body, isCrossRepository: false })));
      }
      if (command === 'pr create') {
        if (gh.refuse !== null) throw new Error(gh.refuse);
        const url = `https://github.com/acme/home/pull/${gh.prs.length + 11}`;
        gh.prs.push({ url, head: flag('--head'), base: flag('--base'), body: flag('--body'), open: true });
        return `${url}\n`;
      }
      const number = /^repos\/acme\/home\/pulls\/(\d+)$/.exec(args.find((arg) => arg.startsWith('repos/')) ?? '')?.[1];
      gh.prs.find((pr) => pr.url.endsWith(`/${number}`))!.body = flag('-f').slice('body='.length);
      return '{}';
    },
  };
  return gh;
}

const API = 'services/api';
const HOME_PR = 'https://github.com/acme/home/pull/11';
const API_PR = 'https://forge.test/owner/name/pulls/1';
const TICKET_URL = 'https://tracker.test/browse/PROJ-7';

describe('open-pr across the repos a Task changed (#1056)', () => {
  let dir: string;
  let home: string;
  let api: string;
  let path: string;
  let branch: string;
  let db: AsyncDbHandle;
  let attempts: AttemptStore;
  let stepRuns: WorkflowStepRunStore;
  let provisioner: WorkspaceProvisioner;
  let task: TaskRow;
  let run: AttemptRow;
  let gh: FakeGh;
  let forgejo: FakeForgejo;
  let workspace: Partial<WorkspaceRow>;
  let escalations: string[];

  const remoteOf = (repo: string): string => git(repo, 'remote', 'get-url', 'origin');
  const remoteTip = (repo: string): string => git(remoteOf(repo), 'rev-parse', branch);
  const hasRemoteBranch = (repo: string): boolean => git(remoteOf(repo), 'branch', '--list', branch) !== '';

  const cloneInto = (target: string, base: string, name: string): void => {
    const bare = join(dir, `${name}.git`);
    git(dir, 'init', '-q', '--bare', '-b', base, bare);
    mkdirSync(target, { recursive: true });
    git(target, 'init', '-q', '-b', base);
    git(target, 'remote', 'add', 'origin', bare);
    commitFile(target, 'shared.txt', `${base}\n`);
  };

  const resolveRepository = async (repoRoot: string, settings: WorkspaceTrackerSettings): Promise<RepositoryAdapter | null> => {
    switch (settings.codeRepository) {
      case 'github':
        return githubRepository(repoRoot, gh.run);
      case 'forgejo':
        return forgejoRepository({ baseUrl: 'https://forge.test', repo: 'owner/name', token: 'good', http: forgejo.http });
      case 'git':
        return gitRepository(repoRoot);
      default:
        return null;
    }
  };

  const openPr = async () => {
    const drive = new AutoDrive(
      () => TICKET_URL,
      undefined,
      async () => workspace,
      undefined,
      undefined,
      undefined,
      resolveRepository,
      async (attempt, opened) => void (await attempts.update(attempt.id, { pullRequestUrl: opened[0]!.url, pullRequests: opened })),
    );
    const engine = new WorkflowEngine({
      library: { getVersion: async (name, version) => ({ name, description: '', subject: 'ticket' as const, text: 'name: flow\ndescription: test\nsteps:\n  - attempts:\n      max: 1\n      steps:\n        - id: noop\n          run: "true"\n  - id: pr\n    uses: open-pr\n', version }) },
      stepRuns,
      spawn: createChildProcessSpawn(testSpawnProcessGroup),
      secrets: async () => ({}),
      cwdFor: () => path,
      baseBranchFor: async () => 'main',
      openPullRequests: (t, r, repos) => drive.openPullRequests(t, r, repos),
      agent: {} as never,
      escalate: async (_task, _run, reason) => void escalations.push(reason),
      complete: async () => undefined,
    });
    await engine.run(task, await attempts.get(run.id), false);
    const step = (await stepRuns.listForTask(task.id)).filter((row) => row.stepId === 'pr').at(-1)!;
    return { outcome: step.outcome, summary: step.summary, outputs: JSON.parse(step.outputs!) as Record<string, unknown> };
  };

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'harmonic-open-pr-')));
    home = join(dir, 'home');
    api = join(home, API);
    cloneInto(home, 'main', 'home-origin');
    commitFile(home, '.gitignore', '/services/api/\n');
    git(home, 'push', '-q', 'origin', 'main');
    cloneInto(api, 'trunk', 'api-origin');
    git(api, 'push', '-q', 'origin', 'trunk');
    gh = fakeGh();
    forgejo = fakeForgejo({ issues: [] });
    workspace = { codeRepository: 'github', childCodeRepositories: { [API]: 'forgejo' } };
    escalations = [];
    db = await openAsyncDb(join(dir, 'data'));
    await seedWorkspace(db, home);
    const tasks = new TaskService(db, () => baselineConfig(), allWorkspaces(db, await makeSettingsStore(join(dir, 'data'))));
    attempts = new AttemptStore(db);
    stepRuns = new WorkflowStepRunStore(db);
    provisioner = new WorkspaceProvisioner({
      attempts,
      sessionStore: new SessionStore(db),
      mergeCoordinator: { resolveBaseBranch: async () => 'main' } as unknown as MergeCoordinator,
      spawnProcessGroup: testSpawnProcessGroup,
      autoDrive: undefined,
      sessionRetirement: undefined,
      events: {},
      worktreesDir: join(dir, 'worktrees'),
    });
    const created = await tasks.create({ prompt: 'Add rate limits\n\nbody', isolationMode: 'worktree', workflow: 'flow' });
    task = (await tasks.claimReady(created.id))!;
    task = await tasks.pinWorkflow(task.id, 'flow@1', 'explicit');
    run = await attempts.create(task.id);
    path = join(dir, 'worktrees', `task-${task.id}`);
    branch = `harmonic/task-${task.id}`;
    await provisioner.prepareWorkspace(task, run, false);
    task = { ...(await tasks.get(task.id)), trackerRef: trackerRef('PROJ-7') };
  });
  afterEach(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('pushes each changed repo and opens a linked PR on its own forge', async () => {
    const homeTip = commitFile(path, 'home.txt');
    const apiTip = commitFile(join(path, API), 'api.txt');

    const step = await openPr();

    expect(step.outcome).toBe('pass');
    expect(remoteTip(home)).toBe(homeTip);
    expect(remoteTip(api)).toBe(apiTip);
    expect(gh.prs).toMatchObject([{ url: HOME_PR, head: branch, base: 'main' }]);
    expect(forgejo.pulls).toMatchObject([{ head: branch, base: 'trunk', title: 'Add rate limits' }]);
    expect(step.outputs).toMatchObject({
      url: HOME_PR,
      number: 11,
      pullRequests: [{ repo: '.', url: HOME_PR, number: 11 }, { repo: API, url: API_PR, number: 1 }],
    });
    expect((await attempts.get(run.id)).pullRequests).toEqual([{ repo: '.', url: HOME_PR }, { repo: API, url: API_PR }]);
    expect(gh.prs[0]!.body).toContain(TICKET_URL);
    expect(gh.prs[0]!.body).toContain(API_PR);
    expect(gh.prs[0]!.body).not.toContain(HOME_PR);
    expect(forgejo.pullRequests[0]!.body).toContain(TICKET_URL);
    expect(forgejo.pullRequests[0]!.body).toContain(HOME_PR);
  });

  it('names the repo whose PR failed, then a rerun reuses the open PR and opens the missing one', async () => {
    commitFile(path, 'home.txt');
    commitFile(join(path, API), 'api.txt');
    gh.refuse = 'GraphQL: was submitted too quickly';

    const failed = await openPr();
    expect(failed.outcome).toBe('fail');
    expect(failed.summary).toContain('the Home Repo: GraphQL: was submitted too quickly');
    expect(failed.summary).not.toContain(`Child Repo ${API}`);
    expect(failed.outputs).toMatchObject({ pullRequests: [{ repo: API, url: API_PR, number: 1 }] });
    expect((await attempts.get(run.id)).pullRequests).toEqual([{ repo: API, url: API_PR }]);

    gh.refuse = null;
    forgejo.pullRequests[0]!.body = `Reviewer notes\n\n${forgejo.pullRequests[0]!.body}`;
    const rerun = await openPr();
    expect(rerun.outcome).toBe('pass');
    expect(forgejo.pullRequests).toHaveLength(1);
    expect(gh.prs).toHaveLength(1);
    expect(forgejo.pullRequests[0]!.body).toMatch(/^Reviewer notes\n/);
    expect(forgejo.pullRequests[0]!.body).toContain(HOME_PR);
    expect(gh.prs[0]!.body).toContain(API_PR);

    const bodies = [gh.prs[0]!.body, forgejo.pullRequests[0]!.body];
    expect((await openPr()).outcome).toBe('pass');
    expect([gh.prs[0]!.body, forgejo.pullRequests[0]!.body]).toEqual(bodies);
    expect(gh.prs).toHaveLength(1);
  });

  it('keeps the single-PR output when only one repo changed, whichever it was', async () => {
    commitFile(join(path, API), 'api.txt');
    const step = await openPr();
    expect(step).toMatchObject({ outcome: 'pass', summary: `opened ${API_PR}`, outputs: { url: API_PR, number: 1 } });
    expect(step.outputs).not.toHaveProperty('pullRequests');
    expect(gh.prs).toEqual([]);
    expect(hasRemoteBranch(home)).toBe(false);
  });

  it('pushes over its own rebased branch but never over commits it does not have', async () => {
    commitFile(path, 'home.txt');
    await openPr();
    git(path, 'commit', '-q', '--amend', '-m', 'rewritten');
    expect((await openPr()).outcome).toBe('pass');
    expect(remoteTip(home)).toBe(git(path, 'rev-parse', 'HEAD'));

    const reviewer = join(dir, 'reviewer');
    git(dir, 'clone', '-q', '-b', branch, remoteOf(home), reviewer);
    const theirs = commitFile(reviewer, 'review.txt');
    git(reviewer, 'push', '-q', 'origin', branch);
    commitFile(path, 'more.txt');
    const refused = await openPr();
    expect(refused.outcome).toBe('fail');
    expect(refused.summary).toContain('the Home Repo');
    expect(refused.summary).toContain('commits this branch does not have');
    git(home, 'fetch', '-q', 'origin');
    expect((await openPr()).outcome).toBe('fail');
    expect(remoteTip(home)).toBe(theirs);

    git(path, 'merge', '-q', '--no-edit', theirs);
    expect((await openPr()).outcome).toBe('pass');
    expect(remoteTip(home)).toBe(git(path, 'rev-parse', 'HEAD'));
  });

  it('fails for a changed Child Repo whose forge opens no PRs, after pushing its branch', async () => {
    workspace = { codeRepository: 'github', childCodeRepositories: { [API]: 'git' } };
    commitFile(path, 'home.txt');
    const tip = commitFile(join(path, API), 'api.txt');
    const step = await openPr();
    expect(step.outcome).toBe('fail');
    expect(step.summary).toContain(`Child Repo ${API}: `);
    expect(remoteTip(api)).toBe(tip);
    expect(gh.prs).toHaveLength(1);
    expect(escalations.join()).toContain(API);
  });

  it('keeps the credentials of an unreachable remote out of the step summary', async () => {
    commitFile(path, 'home.txt');
    git(home, 'remote', 'set-url', 'origin', 'http://user:hunter2@127.0.0.1:1/acme/home.git');
    const step = await openPr();
    expect(step.outcome).toBe('fail');
    expect(step.summary).toContain('could not read');
    expect(step.summary).not.toContain('hunter2');
  });

  it('opens nothing when a Child Repo has commits its Task branch lacks', async () => {
    commitFile(path, 'home.txt');
    git(join(path, API), 'checkout', '-q', '--detach');
    commitFile(join(path, API), 'stray.txt');
    const step = await openPr();
    expect(step.outcome).toBe('fail');
    expect(step.summary).toContain(API);
    expect(gh.prs).toEqual([]);
    expect(hasRemoteBranch(home)).toBe(false);
  });
});
