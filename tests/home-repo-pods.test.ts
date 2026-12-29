import { execFileSync } from 'node:child_process';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ne } from 'drizzle-orm';
import { workflowStepRuns } from '../src/db/schema.js';
import type { PodExecOptions, PodExecResult } from '../src/execution/kubernetes-pods.js';
import { verifyPass } from '../src/repository-proxy/pass.js';
import { createRepositoryProxy } from '../src/repository-proxy/server.js';
import type { CriticDriveRequest, CriticHarnessDrive } from '../src/verification/critic.js';
import { FakePodApi } from './fake-pod-api.js';
import { cancelRunningTasks, inBlock, startServer, stubHarness, waitFor, type TestServer } from './helpers.js';

const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (dir: string, file: string, content = file): string => {
  writeFileSync(join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', file);
  return git(dir, 'rev-parse', 'HEAD');
};

const POD_ROOT = '/workspace';

class HostDirPodApi extends FakePodApi {
  readonly issuedSecrets: Record<string, string>[] = [];
  deletesPodDuring: (script: string) => boolean = () => false;
  onHostBeforeCommand: (script: string) => void = () => undefined;

  constructor(private readonly root: string) {
    super();
  }

  hostPath(pod: string, path: string): string {
    return path.replaceAll(POD_ROOT, join(this.root, pod));
  }

  get onlyPod(): string {
    return [...this.pods.keys()][0]!;
  }

  override async createSecret(namespace: string, name: string, data: Record<string, string>): Promise<void> {
    this.issuedSecrets.push(data);
    await super.createSecret(namespace, name, data);
  }

  override async exec(namespace: string, pod: string, argv: string[], options: PodExecOptions): Promise<PodExecResult> {
    if (this.deletesPodDuring(argv.at(-1)!)) {
      this.pods.delete(pod);
      throw new Error('the pod is gone');
    }
    this.onHostBeforeCommand(argv.at(-1)!);
    mkdirSync(join(this.root, pod), { recursive: true });
    const env = Object.fromEntries(Object.entries(options.env ?? {}).map(([name, value]) => [name, this.hostPath(pod, value)]));
    return super.exec(namespace, pod, argv, { ...options, env, ...(options.cwd === undefined ? {} : { cwd: this.hostPath(pod, options.cwd) }) });
  }
}

interface StepRow {
  stepId: string;
  outcome: string;
  summary: string;
  resolvedPrompt: string | null;
  outputs: { stdout: string; baseSha?: string; conflictedFiles?: string[]; checkpoint?: { sha: string | null; error?: string; childRepos?: { path: string; sha: string | null; forced: boolean; files?: number; error?: string }[] } };
}

const REPOS = { home: { path: '.', base: 'main' }, api: { path: 'services/api', base: 'trunk' }, web: { path: 'services/web', base: 'stable' } } as const;
type RepoName = keyof typeof REPOS;
const NAMES = Object.keys(REPOS) as RepoName[];

describe('a Home Repo Task in Kubernetes pods (#1058)', () => {
  let root: string;
  let server: TestServer;
  let proxy: Server;
  let proxyKey: string;
  let pods: HostDirPodApi;
  let drive: (req: CriticDriveRequest) => string;

  const upstream = (name: RepoName): string => join(root, 'remotes', `${name}.git`);
  const live = (name: RepoName): string => join(root, 'home', REPOS[name].path);
  const branchOf = (id: number): string => `harmonic/task-${id}`;
  const remoteTip = (name: RepoName, id: number): string => git(root, 'ls-remote', upstream(name), `refs/heads/${branchOf(id)}`).split(/\s/)[0]!;
  const remoteLog = (name: RepoName, id: number): string[] => git(upstream(name), 'log', '--format=%s', branchOf(id)).split('\n');
  const commitIn = (path: string, file: string): string => `(cd ${path} && echo ${file} > ${file} && git add ${file} && git commit -qm ${file})`;
  const step = (id: string, run: string, runsOn = ''): string => `  - id: ${id}\n${runsOn ? `    runs_on: ${runsOn}\n` : ''}    run: |\n      ${run}\n`;

  const run = async (steps: string, top = 'runs_on: k8s\n', prompt = 'p'): Promise<number> => {
    const text = `name: pods\ndescription: test\n${top}steps:\n${inBlock(steps)}`;
    const saved = await server.api('PUT', '/api/workflows/pods', { text });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const created = await server.api('POST', '/api/tasks', { prompt, state: 'ready', isolationMode: 'worktree', workflow: 'pods' });
    expect(created.status).toBe(201);
    expect((await server.api('POST', `/api/tasks/${created.body.id}/run`)).status).toBe(201);
    return created.body.id;
  };
  const settled = (id: number, state: 'done' | 'escalated') =>
    waitFor(async () => {
      const { body } = await server.api('GET', `/api/tasks/${id}`);
      if (body.state === 'escalated' && state !== 'escalated') throw new Error(`escalated: ${body.escalationReason}`);
      return body.state === state ? body : undefined;
    }, { timeoutMs: 30_000 });
  const stepRows = async (id: number): Promise<StepRow[]> => (await server.api('GET', `/api/tasks/${id}/workflow-steps`)).body.steps;
  const diffFiles = async (id: number): Promise<string[]> => {
    const attempt = (await server.api('GET', `/api/tasks/${id}/attempts/current`)).body;
    const { files } = (await server.api('GET', `/api/attempts/${attempt.id}/diff/files`)).body as { files: { repo: string; path: string }[] };
    return files.map(({ repo, path }) => `${repo}:${path}`).sort();
  };

  const MERGE = '  - id: merge\n    uses: merge\n';
  const CHECK = '  - id: check\n    uses: post-merge-check\n    with:\n      run: printf "[%s]" "$HARMONIC_CHANGED_REPOS"\n';
  const baseTip = (name: RepoName): string => git(upstream(name), 'rev-parse', REPOS[name].base);
  const parentsOf = (name: RepoName): string[] => git(upstream(name), 'log', '-1', '--format=%P', REPOS[name].base).split(' ');
  const mergeSteps = async (id: number): Promise<{ repo: string; step: string }[]> => {
    const { body } = await server.api('GET', `/api/tasks/${id}/timeline`);
    return (body.events as { kind: string; data: { payload?: { event?: string; repo: string; step: { step: string } } } }[])
      .flatMap(({ kind, data }) => (kind === 'lifecycle' && data.payload?.event === 'merge-step' ? [{ repo: data.payload.repo, step: data.payload.step.step }] : []));
  };
  const onBasePush = (name: RepoName, script: string): void =>
    writeFileSync(join(upstream(name), 'hooks', 'pre-receive'), `#!/bin/sh\nread old new ref\n[ "$ref" = refs/heads/${REPOS[name].base} ] || exit 0\n${script}\n`, { mode: 0o755 });

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'harmonic-home-pods-'));
    mkdirSync(join(root, 'remotes'));
    for (const name of NAMES) {
      git(root, 'init', '-q', '--bare', '-b', REPOS[name].base, upstream(name));
      git(root, 'clone', '-q', upstream(name), live(name));
      git(live(name), 'checkout', '-q', '-B', REPOS[name].base);
      if (name === 'home') commit(live(name), '.gitignore', '/services/api/\n/services/web/\n');
      commit(live(name), 'shared.txt', `${name}\n`);
      git(live(name), 'push', '-q', 'origin', REPOS[name].base);
    }
    pods = new HostDirPodApi(join(root, 'pods'));
    drive = () => '';
    const criticDrive: CriticHarnessDrive = { run: async (req) => ({ output: drive(req), permissionRequests: [] }) };
    server = await startServer(stubHarness(), { dataDir: join(root, 'data'), podApiFactory: () => pods, criticDrive });
    const workspaceId = (await server.app.ctx.workspaces.list())[0]!.id;
    await server.app.ctx.workspaces.update(workspaceId, { workingDir: join(root, 'home'), isolationMode: 'worktree', codeRepository: 'git' });
    await server.app.ctx.settingsStore.updateGlobal({ maxAttempts: 1 });
    const target = { name: 'k8s', authMethod: 'in-cluster', namespace: 'agents', defaultImage: 'img', cpu: '1', memory: '1Gi', concurrencyLimit: 2, repositoryProxyUrl: 'http://pending.invalid' };
    expect((await server.api('POST', '/api/execution-targets', target)).status).toBe(201);
    proxyKey = (await server.api('POST', '/api/execution-targets/k8s/rotate-proxy-key')).body.key;
    proxy = createRepositoryProxy({ key: proxyKey });
    await new Promise<void>((done) => proxy.listen(0, '127.0.0.1', done));
    const repositoryProxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    expect((await server.api('PATCH', '/api/execution-targets/k8s', { repositoryProxyUrl })).status).toBe(200);
    await server.api('PUT', '/api/execution-targets/k8s/credentials/claude', { value: 'oauth-token' });
  });
  afterEach(async () => {
    await cancelRunningTasks(server);
    await server.close();
    proxy.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('clones every repo at its path with its own pass, and pushes only the changed ones after each step', async () => {
    const id = await run(
      step('look', 'cat shared.txt services/api/shared.txt services/web/shared.txt; printf "[%s]" "$HARMONIC_CHANGED_REPOS"') +
        step('work', `${commitIn('.', 'h.txt')} && ${commitIn('services/api', 'a.txt')}`) +
        step('changed', 'echo draft > services/web/draft.txt; printf "[%s]" "$HARMONIC_CHANGED_REPOS"') +
        step('after', 'printf "[%s]" "$HARMONIC_CHANGED_REPOS"; rm services/web/draft.txt') +
        step('leak', 'env'),
    );
    await settled(id, 'done');

    const [look, work, changed, after, leak] = await stepRows(id);
    expect(look!.outputs.stdout).toBe('home\napi\nweb\n[]');
    expect(look!.outputs.checkpoint).not.toHaveProperty('childRepos');
    expect(work!.outputs.checkpoint).toMatchObject({ sha: remoteTip('home', id), childRepos: [{ path: 'services/api', sha: remoteTip('api', id), forced: false, files: 1 }] });
    expect(changed!.outputs.stdout).toBe('[. services/api]');
    expect(changed!.outputs.checkpoint).not.toHaveProperty('childRepos');
    expect(after!.outputs.stdout).toBe('[. services/api services/web]');
    expect(remoteLog('api', id)).toEqual(['a.txt', 'shared.txt']);
    expect(remoteTip('web', id)).toBe('');

    const passes = Object.values(pods.issuedSecrets[0]!).filter((value) => value !== 'oauth-token');
    const covered = passes.map((token) => verifyPass(token, proxyKey)).map((verdict) => (verdict.ok ? { ...verdict.pass, expiresAt: 0 } : verdict));
    expect(covered).toEqual(NAMES.map((name) => ({ codeRepository: upstream(name), baseBranch: REPOS[name].base, ticketBranch: branchOf(id), expiresAt: 0 })));
    expect(leak!.outputs.stdout.match(/^HARMONIC_PASS.*$/gm)!.sort()).toEqual(['HARMONIC_PASS=***', 'HARMONIC_PASS_1=***', 'HARMONIC_PASS_2=***']);
    for (const pass of passes) {
      expect(JSON.stringify(await stepRows(id))).not.toContain(pass);
      expect(JSON.stringify(pods.execs)).not.toContain(pass);
    }
    expect(pods.pods.size + pods.secrets.size).toBe(0);
    expect(await diffFiles(id)).toEqual(['.:h.txt', 'services/api:a.txt']);
  });

  it('restores every repo from its last checkpoint when a pod is lost', async () => {
    let lost = 0;
    pods.deletesPodDuring = (script) => script.includes('LOSE') && lost++ === 0;
    const id = await run(step('work', `${commitIn('.', 'h.txt')} && ${commitIn('services/api', 'a.txt')}`) + step('again', `: LOSE; cat h.txt services/api/a.txt services/web/shared.txt && ${commitIn('services/web', 'w.txt')}`));
    await settled(id, 'done');

    expect(lost).toBe(2);
    expect(pods.issuedSecrets).toHaveLength(2);
    expect((await stepRows(id))[1]!.outputs.stdout).toBe('h.txt\na.txt\nweb\n');
    expect(remoteLog('api', id)).toEqual(['a.txt', 'shared.txt']);
    expect(remoteLog('web', id)).toEqual(['w.txt', 'shared.txt']);
  });

  it('hands every repo from one step pod to the next', async () => {
    const id = await run(step('one', commitIn('services/api', 'a.txt'), 'k8s') + step('two', `test -f services/api/a.txt && ${commitIn('services/api', 'b.txt')}`, 'k8s') + step('three', 'cat services/api/a.txt services/api/b.txt', 'k8s'), '');
    await settled(id, 'done');
    expect((await stepRows(id))[2]!.outputs.stdout).toBe('a.txt\nb.txt\n');
    expect(remoteLog('api', id)).toEqual(['b.txt', 'a.txt', 'shared.txt']);
  });

  it('picks up a step pod\'s Child Repo commits in the workflow pod', async () => {
    const id = await run(step('one', 'true') + step('two', commitIn('services/api', 'a.txt'), 'k8s') + step('three', 'cat services/api/a.txt services/web/shared.txt'));
    await settled(id, 'done');
    expect((await stepRows(id))[2]!.outputs.stdout).toBe('a.txt\nweb\n');
  });

  it('rebases every repo onto its remote base and force-pushes the rewritten ones, with only the Task\'s own files in the diff', async () => {
    const move = (name: RepoName): string => `cd ${live(name)} && echo m > moved-${name}.txt && git add . && git -c user.name=t -c user.email=t@t commit -qm moved-${name} && git push -q origin ${REPOS[name].base} && git reset -q --hard HEAD~1`;
    const id = await run(step('work', commitIn('services/api', 'a.txt')) + step('move', `(${move('api')}) && (${move('web')})`) + '  - id: rb\n    uses: rebase\n' + step('list', 'ls services/api services/web'));
    await settled(id, 'done');

    const rebase = (await stepRows(id))[2]!;
    expect(rebase.summary).toBe(`rebased onto ${git(upstream('home'), 'rev-parse', 'main')}, ${git(upstream('api'), 'rev-parse', 'trunk')} in services/api, ${git(upstream('web'), 'rev-parse', 'stable')} in services/web`);
    expect(rebase.outputs.checkpoint!.childRepos).toMatchObject([{ path: 'services/api', forced: true }]);
    expect(remoteLog('api', id)).toEqual(['a.txt', 'moved-api', 'shared.txt']);
    expect(remoteTip('web', id)).toBe('');
    expect((await stepRows(id))[3]!.outputs.stdout).toContain('moved-web.txt');
    expect(await diffFiles(id)).toEqual(['services/api:a.txt']);
  });

  it('names the Child Repo a rebase conflicts in and leaves its remote branch at the last checkpoint', async () => {
    const id = await run(step('work', commitIn('services/api', 'clash.txt')) + step('move', `cd ${live('api')} && echo other > clash.txt && git add . && git commit -qm clash && git push -q origin trunk`) + '  - id: rb\n    uses: rebase\n');
    const task = await settled(id, 'escalated');
    expect(task.escalationReason).toContain('rebase conflict in Child Repo services/api: clash.txt');
    const rows = await stepRows(id);
    expect(rows[2]!.outputs.conflictedFiles).toEqual(['services/api/clash.txt']);
    expect(remoteTip('api', id)).toBe(rows[0]!.outputs.checkpoint!.childRepos![0]!.sha);
  });

  it('refuses to start, naming the Child Repo, when one has no remote or is on another host', async () => {
    git(live('api'), 'remote', 'remove', 'origin');
    const noRemote = await settled(await run(step('one', 'true')), 'escalated');
    expect(noRemote.escalationReason).toContain('Child Repo services/api: it has no origin remote');

    git(live('api'), 'remote', 'add', 'origin', 'https://token@git.example.test/org/api.git');
    const elsewhere = await settled(await run(step('one', 'true') + step('two', 'true', 'k8s'), ''), 'escalated');
    expect(elsewhere.escalationReason).toContain('Child Repo services/api: its remote is on git.example.test, but the Home Repo\'s is on a local path');
    expect(elsewhere.escalationReason).not.toContain('token');
    expect(pods.calls).toEqual([]);
    expect(await stepRows(elsewhere.id)).toEqual([]);
  });

  it('hands over every repo when local and Kubernetes steps mix', async () => {
    const agentWork = JSON.stringify({
      writeFiles: { 'services/api/a.txt': 'a.txt\n' },
      commit: false,
      gitExec: [['-C', 'services/api', 'add', '-A'], ['-C', 'services/api', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a.txt']],
    });
    const id = await run(
      '  - id: local-one\n    uses: agent\n    with:\n      harness: claude\n      model: stub-model\n' +
        step('pod-two', `cat services/api/a.txt services/web/shared.txt && ${commitIn('.', 'h.txt')} && ${commitIn('services/web', 'w.txt')}`, 'k8s') +
        step('local-three', 'cat h.txt services/api/a.txt services/web/w.txt; printf "[%s]" "$HARMONIC_CHANGED_REPOS"') +
        '  - id: keep\n    uses: artifact\n',
      '',
      agentWork,
    );
    await settled(id, 'done');

    const rows = await stepRows(id);
    expect(rows[1]!.outputs.stdout).toBe('a.txt\nweb\n');
    expect(rows[1]!.outputs.checkpoint!.childRepos).toEqual([{ path: 'services/web', sha: remoteTip('web', id), forced: false, files: 1 }]);
    expect(rows[2]!.outputs.stdout).toBe('h.txt\na.txt\nw.txt\n[. services/api services/web]');
    expect(remoteLog('api', id)).toEqual(['a.txt', 'shared.txt']);
    expect(await diffFiles(id)).toEqual(['.:h.txt', 'services/api:a.txt', 'services/web:w.txt']);
  });

  it('does not count upstream commits as the Task\'s once a pod rebased past the local base', async () => {
    const move = `cd ${live('home')} && echo m > moved.txt && git add . && git -c user.name=t -c user.email=t@t commit -qm moved && git push -q origin main && git reset -q --hard HEAD~1`;
    const id = await run(step('work', commitIn('services/api', 'a.txt'), 'k8s') + step('move', move, 'k8s') + '  - id: rb\n    uses: rebase\n    runs_on: k8s\n' + step('local', 'cat moved.txt; printf "[%s]" "$HARMONIC_CHANGED_REPOS"', 'local'), '');
    await settled(id, 'done');
    expect((await stepRows(id))[3]!.outputs.stdout).toBe('m\n[services/api]');
    expect(await diffFiles(id)).toEqual(['services/api:a.txt']);
  });

  it('never overwrites a step pod\'s Child Repo commits when the workflow pod could not read the remote', async () => {
    let syncs = 0;
    pods.onHostBeforeCommand = (script) => {
      const childSync = script.includes('reset -q --hard') && script.includes('ls-remote');
      if (childSync && syncs++ === 0) renameSync(upstream('api'), `${upstream('api')}.away`);
      else if (existsSync(`${upstream('api')}.away`)) renameSync(`${upstream('api')}.away`, upstream('api'));
    };
    const id = await run(step('one', commitIn('services/api', 'a.txt')) + step('two', commitIn('services/api', 'b.txt'), 'k8s') + step('three', 'true'));
    const task = await settled(id, 'escalated');
    if (existsSync(`${upstream('api')}.away`)) renameSync(`${upstream('api')}.away`, upstream('api'));
    expect(syncs).toBeGreaterThan(0);
    expect(task.escalationReason).toContain('Child Repo services/api');
    expect(remoteLog('api', id)).toEqual(['b.txt', 'a.txt', 'shared.txt']);
  });

  it('measures the workflow pod\'s changes from the new base after a step pod rebased', async () => {
    const move = `cd ${live('home')} && echo m > moved.txt && git add . && git commit -qm moved && git push -q origin main`;
    const id = await run(step('work', commitIn('services/api', 'a.txt')) + step('move', move) + '  - id: rb\n    uses: rebase\n    runs_on: k8s\n' + step('look', 'printf "[%s]" "$HARMONIC_CHANGED_REPOS"'));
    await settled(id, 'done');
    expect((await stepRows(id))[3]!.outputs.stdout).toBe('[services/api]');
  });

  it('resumes a mixed workflow from the last checkpoint when the local worktree missed it', async () => {
    onBasePush('home', 'exit 1');
    const id = await run(step('pod-one', `${commitIn('.', 'h.txt')} && ${commitIn('services/api', 'a.txt')}`, 'k8s') + step('local-two', 'test -f services/api/a.txt', 'local') + '  - id: merge\n    uses: merge\n', '');
    await settled(id, 'escalated');
    const tree = join(root, 'data', 'worktrees', `task-${id}`);
    git(join(tree, 'services/api'), 'reset', '-q', '--hard', 'trunk');
    await server.app.ctx.asyncDb.write((db) => db.delete(workflowStepRuns).where(ne(workflowStepRuns.stepId, 'pod-one')).run());
    rmSync(join(upstream('home'), 'hooks', 'pre-receive'));
    expect((await server.api('POST', `/api/tasks/${id}/accept`)).status).toBeLessThan(300);
    await waitFor(async () => ((await server.api('GET', `/api/tasks/${id}`)).body.state === 'done' ? true : undefined), { timeoutMs: 30_000 });
    expect(remoteLog('api', id)).toEqual(['a.txt', 'shared.txt']);
    expect(git(upstream('api'), 'show', 'trunk:a.txt')).toBe('a.txt');
  });

  it('gives an agent and a Critic in the pod every repo, and finds uncommitted work in a Child Repo', async () => {
    const prompts: string[] = [];
    drive = (req) => {
      prompts.push(req.prompt);
      const api = join(pods.hostPath(pods.onlyPod, req.cwd), 'services/api');
      if (prompts.length === 1) writeFileSync(join(api, 'agent.txt'), 'work');
      if (prompts.length === 2) commit(api, 'agent.txt', 'work');
      return JSON.stringify({ verdict: 'pass', summary: 'fine' });
    };
    const id = await run('  - id: build\n    uses: agent\n    with:\n      harness: claude\n      model: stub-model\n      prompt: do it\n      continueAttempts: 1\n  - id: judge\n    uses: critic\n    with:\n      harness: claude\n      model: stub-model\n      prompt: judge it\n');
    await settled(id, 'done');

    const [build, nudge, judge] = prompts;
    expect(build).toContain('- `services/web`: base branch `stable`');
    expect(nudge).toContain('- services/api');
    expect(judge).toContain(`- \`services/api\`: base branch \`trunk\`, base revision ${git(live('api'), 'rev-parse', 'trunk')}, candidate revision ${remoteTip('api', id)}`);
    expect(judge).toContain('- `services/web`: base branch `stable`, unchanged');
  });

  it('fails a Critic that commits in a Child Repo in the pod', async () => {
    drive = (req) => {
      commit(join(pods.hostPath(pods.onlyPod, req.cwd), 'services/web'), 'sneaky.txt');
      return JSON.stringify({ verdict: 'pass', summary: 'fine' });
    };
    const task = await settled(await run('  - id: judge\n    uses: critic\n    with:\n      harness: claude\n      model: stub-model\n      prompt: judge it\n'), 'escalated');
    expect(task.escalationReason).toContain('a critic must not change the work it judges');
  });

  it('merges every repo a pod changed into its remote base and skips the unchanged one', async () => {
    const [home, api, web] = NAMES.map(baseTip);
    const id = await run(step('work', `${commitIn('.', 'h.txt')} && ${commitIn('services/api', 'a.txt')}`) + MERGE + CHECK);
    await settled(id, 'done');

    expect(parentsOf('home')).toEqual([home, remoteTip('home', id)]);
    expect(parentsOf('api')).toEqual([api, remoteTip('api', id)]);
    expect(baseTip('web')).toBe(web);
    const [, merge, check] = await stepRows(id);
    expect(merge!.summary).toContain('into main in the Home Repo, trunk in services/api');
    expect(check!.outputs.stdout).toBe('[. services/api]');
    expect(await mergeSteps(id)).toEqual(['.', 'services/api'].flatMap((repo) => [{ repo, step: 'started' }, { repo, step: 'post-check-skipped' }]).concat(['.', 'services/api'].map((repo) => ({ repo, step: 'merged' }))));
    expect(git(live('api'), 'rev-parse', 'trunk')).toBe(api);
  });

  it('merges a Child Repo change when the Home Repo has none', async () => {
    const home = baseTip('home');
    const id = await run(step('work', commitIn('services/api', 'a.txt')) + MERGE + CHECK);
    await settled(id, 'done');
    expect(git(upstream('api'), 'show', 'trunk:a.txt')).toBe('a.txt');
    expect(baseTip('home')).toBe(home);
    expect((await stepRows(id))[2]!.outputs.stdout).toBe('[services/api]');
  });

  const clashInApi = (): string => `cd ${live('api')} && echo other > clash.txt && git add . && git commit -qm clash && git push -q origin trunk`;

  it('pushes nothing when one repo conflicts, and names it with its files', async () => {
    const [home, , web] = NAMES.map(baseTip);
    const id = await run(step('work', NAMES.map((name) => commitIn(REPOS[name].path, 'clash.txt')).join(' && ')) + step('clash', clashInApi()) + MERGE);
    const api = await waitFor(async () => (git(upstream('api'), 'log', '-1', '--format=%s', 'trunk') === 'clash' ? baseTip('api') : undefined), { timeoutMs: 30_000 });
    const task = await settled(id, 'escalated');

    expect(task.escalationReason).toContain('Child Repo services/api stopped the merge. Nothing was published.');
    expect(NAMES.map(baseTip)).toEqual([home, api, web]);
    const merge = (await stepRows(id)).at(-1)!;
    expect(merge.outcome).toBe('conflict');
    expect(merge.outputs.conflictedFiles).toEqual(['services/api/clash.txt']);
  });

  it('pushes the merge a resolve turn settled, and leaves the other repos\' merges alone', async () => {
    drive = (req) => {
      writeFileSync(join(req.cwd, 'clash.txt'), 'both\n');
      git(req.cwd, 'add', 'clash.txt');
      return '';
    };
    const id = await run(step('work', `${commitIn('.', 'h.txt')} && ${commitIn('services/api', 'clash.txt')}`) + step('clash', clashInApi()) + MERGE);
    await settled(id, 'done');
    expect(git(upstream('api'), 'show', 'trunk:clash.txt')).toBe('both');
    expect(git(upstream('home'), 'show', 'main:h.txt')).toBe('h.txt');
  });

  it('rebuilds only the merge of a repo whose remote base moves before its push', async () => {
    const moved = join(root, 'moved');
    onBasePush('api', `[ -e ${moved} ] && exit 0\ntouch ${moved}\nunset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES\nexport GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t\ngit update-ref $ref $(git commit-tree $old^{tree} -p $old -m concurrent)`);
    const home = baseTip('home');
    const id = await run(step('work', NAMES.map((name) => commitIn(REPOS[name].path, 't.txt')).join(' && ')) + MERGE);
    await settled(id, 'done');

    expect(git(upstream('api'), 'log', '-1', '--format=%s', 'trunk^1')).toBe('concurrent');
    expect(git(upstream('api'), 'show', 'trunk:t.txt')).toBe('t.txt');
    expect(parentsOf('home')).toEqual([home, remoteTip('home', id)]);
    expect((await mergeSteps(id)).filter(({ step }) => step === 'reconciled')).toEqual([{ repo: 'services/api', step: 'reconciled' }]);
    expect((await mergeSteps(id)).filter(({ step }) => step === 'merged')).toHaveLength(3);
  });

  it('lists the pushed repos when a push fails partway, and a retry pushes only the rest', async () => {
    onBasePush('api', 'echo trunk is protected >&2; exit 1');
    const [, api, web] = NAMES.map(baseTip);
    const work = NAMES.map((name) => `(test -f ${REPOS[name].path}/t.txt || ${commitIn(REPOS[name].path, 't.txt')})`).join(' && ');
    const id = await run(step('work', work) + MERGE);
    const task = await settled(id, 'escalated');

    expect(task.escalationReason).toContain('Child Repo services/api stopped the merge. Pushed: Home Repo (into main). Not pushed: Child Repo services/api (into trunk), Child Repo services/web (into stable). Retry pushes only the rest.');
    expect(task.escalationReason).toContain("Couldn't push trunk to origin:");
    expect(task.escalationReason).toContain('trunk is protected');
    const home = baseTip('home');
    expect(git(upstream('home'), 'show', 'main:t.txt')).toBe('t.txt');
    expect([baseTip('api'), baseTip('web')]).toEqual([api, web]);

    rmSync(join(upstream('api'), 'hooks', 'pre-receive'));
    expect((await server.api('POST', `/api/tasks/${id}/retry`, { guidance: 'finish the merge', startNow: true })).status).toBe(200);
    await settled(id, 'done');

    expect(baseTip('home')).toBe(home);
    expect(git(upstream('api'), 'show', 'trunk:t.txt')).toBe('t.txt');
    expect(git(upstream('web'), 'show', 'stable:t.txt')).toBe('t.txt');
    expect((await stepRows(id)).at(-1)!.summary).toContain('into main in the Home Repo, trunk in services/api, stable in services/web');
    expect(await diffFiles(id)).toEqual(['.:t.txt', 'services/api:t.txt', 'services/web:t.txt']);
  });

  it('never skips a changed repo whose Ticket branch is gone from the remote', async () => {
    const home = baseTip('home');
    const drop = `git -C ${upstream('api')} for-each-ref --format='delete %(refname)' refs/heads/harmonic | git -C ${upstream('api')} update-ref --stdin`;
    const id = await run(step('work', `${commitIn('.', 'h.txt')} && ${commitIn('services/api', 'a.txt')}`) + step('drop', drop) + MERGE);
    const task = await settled(id, 'escalated');
    expect(task.escalationReason).toContain('Child Repo services/api stopped the merge. Nothing was published.');
    expect(task.escalationReason).toContain('is missing on origin');
    expect(baseTip('home')).toBe(home);
  });

  it('merges a Home Repo change and runs post-merge-check with every repo at its remote base', async () => {
    const id = await run(`${step('work', commitIn('.', 'h.txt'))}  - id: merge\n    uses: merge\n  - id: check\n    uses: post-merge-check\n    with:\n      run: cat h.txt services/api/shared.txt services/web/shared.txt && printf "[%s]" "$HARMONIC_CHANGED_REPOS"\n`);
    await settled(id, 'done');
    expect((await stepRows(id))[2]!.outputs.stdout).toBe('h.txt\napi\nweb\n[.]');
    expect(await diffFiles(id)).toEqual(['.:h.txt']);
  });

  it('names a Child Repo whose clone or push fails, and still saves the others', async () => {
    writeFileSync(join(upstream('api'), 'hooks', 'pre-receive'), '#!/bin/sh\necho no pushes today >&2\nexit 1\n', { mode: 0o755 });
    const id = await run(step('work', `${commitIn('services/api', 'a.txt')} && ${commitIn('services/web', 'w.txt')}`));
    const task = await settled(id, 'escalated');
    expect(task.escalationReason).toContain('checkpoint push failed: Child Repo services/api:');
    expect(remoteLog('web', id)).toEqual(['w.txt', 'shared.txt']);

    git(live('api'), 'checkout', '-q', '-b', 'never-pushed');
    const unpushed = await settled(await run(step('one', 'true')), 'escalated');
    expect(unpushed.escalationReason).toContain('cloning Child Repo services/api through the Repository Proxy failed');
    expect(pods.pods.size + pods.secrets.size).toBe(0);
  });
});
