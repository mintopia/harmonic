import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { baselineConfig } from '../src/config.js';
import { openAsyncDb, type AsyncDbHandle } from '../src/db/async.js';
import type { TaskRepo, TaskRow } from '../src/db/schema.js';
import { AttemptStore } from '../src/domain/attempts.js';
import { bundledEnginePrompts } from '../src/domain/bundled-prompts.js';
import { TaskService } from '../src/domain/tasks.js';
import { WorkflowStepRunStore } from '../src/domain/workflow-step-runs.js';
import { WorkflowEngine } from '../src/execution/workflow-engine.js';
import { createChildProcessSpawn } from '../src/verification/command-verifier.js';
import { allWorkspaces, inBlock, makeSettingsStore, seedWorkspace, testSpawnProcessGroup } from './helpers.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const commitFile = (dir: string, file: string, content = 'work\n'): void => {
  writeFileSync(join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `write ${file}`);
};

const initRepo = (dir: string, branch: string): void => {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  commitFile(dir, 'name.txt', `${branch}\n`);
  commitFile(dir, 'check.sh', 'echo "checked $(cat name.txt)"\n');
};

const PRINT = 'printf "[%s]" "$HARMONIC_CHANGED_REPOS"';
const LOOP = 'for repo in $HARMONIC_CHANGED_REPOS; do (cd "$repo" && sh check.sh); done';
const API = 'services/api';
const WEB = 'services/web';
const BRANCH = 'harmonic/task-1';

describe('HARMONIC_CHANGED_REPOS (#1054)', () => {
  let dir: string;
  let home: string;
  let api: string;
  let web: string;
  let tree: string;
  let db: AsyncDbHandle;
  let tasks: TaskService;
  let attempts: AttemptStore;
  let escalations: string[];

  const repoAt = (path: string, at: string): TaskRepo => ({ path, baseBranch: git(at, 'symbolic-ref', '--short', 'HEAD'), baseOid: git(at, 'rev-parse', 'HEAD') });
  const allRepos = (): TaskRepo[] => [repoAt('.', home), repoAt(API, api), repoAt(WEB, web)];

  const runSteps = async (steps: string, { repos, cwd = home, branch = null }: { repos: TaskRepo[]; cwd?: string; branch?: string | null }) => {
    const created = await tasks.create({ prompt: 'p', workflow: 'flow' });
    const task: TaskRow = { ...(await tasks.pinWorkflow(created.id, 'flow@1', 'explicit')), repos };
    const run = await attempts.create(task.id);
    escalations = [];
    await new WorkflowEngine({
      library: { getVersion: async (name, version) => ({ name, description: '', subject: 'ticket' as const, text: `name: flow\ndescription: test\nsteps:\n${inBlock(steps)}`, version }) },
      stepRuns: new WorkflowStepRunStore(db),
      spawn: createChildProcessSpawn(testSpawnProcessGroup),
      secrets: async () => ({}),
      cwdFor: () => cwd,
      baseBranchFor: async () => 'main',
      agent: { drive: { run: async () => { throw new Error('no agent'); } }, getConfig: () => baselineConfig(), prompts: bundledEnginePrompts, route: async () => { throw new Error('no route'); }, resolveOption: async () => { throw new Error('no option'); }, resolvePrompt: async (text) => text, promptFields: async () => ({}) as never },
      escalate: async (_task, _run, reason) => { escalations.push(reason); },
      complete: async () => undefined,
    }).run(task, { ...run, branch, baseBranch: branch === null ? null : 'main' });
    return (await new WorkflowStepRunStore(db).listForTask(task.id)).map((row) => ({ outcome: row.outcome, summary: row.summary, stdout: (JSON.parse(row.outputs!) as { stdout: string }).stdout }));
  };
  const runStep = (script: string): string => `  - id: check\n    run: '${script}'\n`;
  const postMerge = (script: string): string => `  - id: check\n    uses: post-merge-check\n    with:\n      run: '${script}'\n`;

  const addTrees = (): void => {
    git(home, 'worktree', 'add', '-q', '-b', BRANCH, tree);
    git(api, 'worktree', 'add', '-q', '-b', BRANCH, join(tree, API));
    git(web, 'worktree', 'add', '-q', '-b', BRANCH, join(tree, WEB));
  };
  const mergeBranch = (repo: string): string => git(repo, 'merge', '-q', '--no-ff', BRANCH, '-m', 'merge');
  const worktreeCounts = (): number[] => [home, api, web].map((repo) => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length);
  const scratchDirs = (): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith('harmonic-post-merge-'));

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'harmonic-changed-repos-'));
    home = join(dir, 'home');
    api = join(home, API);
    web = join(home, WEB);
    tree = join(dir, 'tree');
    initRepo(home, 'main');
    commitFile(home, '.gitignore', '/services/api/\n/services/web/\n');
    initRepo(api, 'trunk');
    initRepo(web, 'stable');
    db = await openAsyncDb(dir);
    await seedWorkspace(db, home);
    tasks = new TaskService(db, () => baselineConfig(), allWorkspaces(db, await makeSettingsStore(dir)));
    attempts = new AttemptStore(db);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  describe('in direct mode', () => {
    it('lists the Home Repo as . and each changed Child Repo, committed or not, and loops over them', async () => {
      const repos = allRepos();
      commitFile(home, 'feature.txt');
      writeFileSync(join(web, 'dirty.txt'), 'left\n');
      const [printed, looped] = await runSteps(runStep(PRINT) + runStep(LOOP).replace('id: check', 'id: loop'), { repos });
      expect(printed).toMatchObject({ outcome: 'pass', stdout: `[. ${WEB}]` });
      expect(looped).toMatchObject({ outcome: 'pass', stdout: 'checked main\nchecked stable\n' });
    });

    it('is . or empty when there are no Child Repos', async () => {
      const repos = [repoAt('.', home)];
      expect((await runSteps(runStep(PRINT), { repos }))[0]!.stdout).toBe('[]');
      commitFile(home, 'feature.txt');
      expect((await runSteps(runStep(PRINT), { repos }))[0]!.stdout).toBe('[.]');
    });

    it('counts the first commit of a repo that had none', async () => {
      const repos = [repoAt('.', home), { path: API, baseBranch: 'trunk', baseOid: null }];
      expect((await runSteps(runStep(PRINT), { repos }))[0]!.stdout).toBe(`[${API}]`);
    });

    it('does not mistake the Home Repo for a Child Repo that has gone', async () => {
      const repos = allRepos();
      rmSync(join(api, '.git'), { recursive: true });
      const [step] = await runSteps(runStep(PRINT), { repos });
      expect(step).toMatchObject({ outcome: 'inconclusive' });
      expect(step!.summary).toContain(`Child Repo ${API}`);
    });

    it('gives post-merge-check the same list', async () => {
      const repos = allRepos();
      commitFile(api, 'feature.txt');
      expect((await runSteps(postMerge(PRINT), { repos }))[0]).toMatchObject({ outcome: 'pass', stdout: `[${API}]` });
    });
  });

  describe('in worktree mode', () => {
    it('ignores commits that arrived on a base, and still lists a repo after its branch merged', async () => {
      const repos = allRepos();
      addTrees();
      commitFile(join(tree, API), 'feature.txt');
      commitFile(web, 'elsewhere.txt');
      git(join(tree, WEB), 'rebase', '-q', 'stable');
      expect((await runSteps(runStep(PRINT), { repos, cwd: tree, branch: BRANCH }))[0]!.stdout).toBe(`[${API}]`);
      mergeBranch(api);
      expect((await runSteps(runStep(PRINT), { repos, cwd: tree, branch: BRANCH }))[0]!.stdout).toBe(`[${API}]`);
    });
  });

  describe('post-merge-check', () => {
    let repos: TaskRepo[];
    beforeEach(() => {
      repos = allRepos();
      addTrees();
      commitFile(join(tree, API), 'feature.txt');
      mergeBranch(api);
    });
    const check = (script: string) => runSteps(postMerge(script), { repos, cwd: tree, branch: BRANCH });

    it('runs in a checkout of every repo at its base, then removes it', async () => {
      const before = scratchDirs();
      const seen = join(dir, 'seen');
      const [step] = await check(`${LOOP}; ${PRINT}; for r in . ${API} ${WEB}; do git -C $r rev-parse HEAD; done > ${seen}; pwd >> ${seen}; test -f ${API}/feature.txt`);
      expect(step).toMatchObject({ outcome: 'pass', stdout: `checked trunk\n[${API}]` });
      const [homeOid, apiOid, webOid, cwd] = readFileSync(seen, 'utf8').trim().split('\n');
      expect([homeOid, apiOid, webOid]).toEqual([git(home, 'rev-parse', 'main'), git(api, 'rev-parse', 'trunk'), git(web, 'rev-parse', 'stable')]);
      expect(cwd).not.toBe(tree);
      expect(existsSync(cwd!)).toBe(false);
      expect(worktreeCounts()).toEqual([2, 2, 2]);
      expect(scratchDirs()).toEqual(before);
    });

    it('removes the checkout when the check fails', async () => {
      const before = scratchDirs();
      expect((await check('exit 3'))[0]).toMatchObject({ outcome: 'fail' });
      expect(worktreeCounts()).toEqual([2, 2, 2]);
      expect(scratchDirs()).toEqual(before);
    });

    it('removes the checkout when a Child Repo cannot be checked out, and names it', async () => {
      const before = scratchDirs();
      repos = repos.map((repo) => (repo.path === WEB ? { ...repo, baseBranch: 'gone' } : repo));
      const [step] = await check('true');
      expect(step).toMatchObject({ outcome: 'inconclusive' });
      expect(step!.summary).toContain(`Child Repo ${WEB}`);
      expect(worktreeCounts()).toEqual([2, 2, 2]);
      expect(scratchDirs()).toEqual(before);
    });

    it('never touches the live clones when the base has a symlink on the way to a Child Repo', async () => {
      writeFileSync(join(home, '.gitignore'), '/services\n');
      git(home, 'add', '-A');
      const blob = execFileSync('git', ['-C', home, 'hash-object', '-w', '--stdin'], { input: join(home, 'services'), encoding: 'utf8' }).trim();
      git(home, 'update-index', '--add', '--cacheinfo', `120000,${blob},services`);
      git(home, 'commit', '-q', '-m', 'symlink services');
      expect((await check(`test ! -L services && test -f ${API}/feature.txt`))[0]).toMatchObject({ outcome: 'pass' });
      expect(existsSync(join(api, 'feature.txt'))).toBe(true);
      expect(existsSync(join(web, 'name.txt'))).toBe(true);
      expect(worktreeCounts()).toEqual([2, 2, 2]);
    });
  });
});
