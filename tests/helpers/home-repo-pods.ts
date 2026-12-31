import { execFileSync } from 'node:child_process';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'vitest';
import type { PodExecOptions, PodExecResult } from '../../src/execution/kubernetes-pods.js';
import { createRepositoryProxy } from '../../src/repository-proxy/server.js';
import type { CriticDriveRequest, CriticHarnessDrive } from '../../src/verification/critic.js';
import { FakePodApi } from '../fake-pod-api.js';
import { cancelRunningTasks, inBlock, startServer, stubHarness, waitFor, type TestServer } from '../helpers.js';

const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
export const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const commit = (dir: string, file: string, content = file): string => {
  writeFileSync(join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', file);
  return git(dir, 'rev-parse', 'HEAD');
};

const POD_ROOT = '/workspace';

export class HostDirPodApi extends FakePodApi {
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

export interface StepRow {
  stepId: string;
  outcome: string;
  summary: string;
  resolvedPrompt: string | null;
  outputs: { stdout: string; baseSha?: string; conflictedFiles?: string[]; checkpoint?: { sha: string | null; error?: string; childRepos?: { path: string; sha: string | null; forced: boolean; files?: number; error?: string }[] } };
}

export const REPOS = { home: { path: '.', base: 'main' }, api: { path: 'services/api', base: 'trunk' }, web: { path: 'services/web', base: 'stable' } } as const;
export type RepoName = keyof typeof REPOS;
export const NAMES = Object.keys(REPOS) as RepoName[];

export let root: string;
export let server: TestServer;
export let proxyKey: string;
export let pods: HostDirPodApi;
let proxy: Server;
let drive: (req: CriticDriveRequest) => string;

export const upstream = (name: RepoName): string => join(root, 'remotes', `${name}.git`);
export const live = (name: RepoName): string => join(root, 'home', REPOS[name].path);
export const branchOf = (id: number): string => `harmonic/task-${id}`;
export const remoteTip = (name: RepoName, id: number): string => git(root, 'ls-remote', upstream(name), `refs/heads/${branchOf(id)}`).split(/\s/)[0]!;
export const remoteLog = (name: RepoName, id: number): string[] => git(upstream(name), 'log', '--format=%s', branchOf(id)).split('\n');
export const commitIn = (path: string, file: string): string => `(cd ${path} && echo ${file} > ${file} && git add ${file} && git commit -qm ${file})`;
export const step = (id: string, run: string, runsOn = ''): string => `  - id: ${id}\n${runsOn ? `    runs_on: ${runsOn}\n` : ''}    run: |\n      ${run}\n`;

export const run = async (steps: string, top = 'runs_on: k8s\n', prompt = 'p'): Promise<number> => {
  const text = `name: pods\ndescription: test\n${top}steps:\n${inBlock(steps)}`;
  const saved = await server.api('PUT', '/api/workflows/pods', { text });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  const created = await server.api('POST', '/api/tasks', { prompt, state: 'ready', isolationMode: 'worktree', workflow: 'pods' });
  expect(created.status).toBe(201);
  expect((await server.api('POST', `/api/tasks/${created.body.id}/run`)).status).toBe(201);
  return created.body.id;
};
export const settled = (id: number, state: 'done' | 'escalated') =>
  waitFor(async () => {
    const { body } = await server.api('GET', `/api/tasks/${id}`);
    if (body.state === 'escalated' && state !== 'escalated') throw new Error(`escalated: ${body.escalationReason}`);
    return body.state === state ? body : undefined;
  }, { timeoutMs: 30_000 });
export const stepRows = async (id: number): Promise<StepRow[]> => (await server.api('GET', `/api/tasks/${id}/workflow-steps`)).body.steps;
export const diffFiles = async (id: number): Promise<string[]> => {
  const attempt = (await server.api('GET', `/api/tasks/${id}/attempts/current`)).body;
  const { files } = (await server.api('GET', `/api/attempts/${attempt.id}/diff/files`)).body as { files: { repo: string; path: string }[] };
  return files.map(({ repo, path }) => `${repo}:${path}`).sort();
};
export const onBasePush = (name: RepoName, script: string): void =>
  writeFileSync(join(upstream(name), 'hooks', 'pre-receive'), `#!/bin/sh\nread old new ref\n[ "$ref" = refs/heads/${REPOS[name].base} ] || exit 0\n${script}\n`, { mode: 0o755 });

const createRepos = (): void => {
  mkdirSync(join(root, 'remotes'));
  for (const name of NAMES) {
    git(root, 'init', '-q', '--bare', '-b', REPOS[name].base, upstream(name));
    git(root, 'clone', '-q', upstream(name), live(name));
    git(live(name), 'checkout', '-q', '-B', REPOS[name].base);
    if (name === 'home') commit(live(name), '.gitignore', '/services/api/\n/services/web/\n');
    commit(live(name), 'shared.txt', `${name}\n`);
    git(live(name), 'push', '-q', 'origin', REPOS[name].base);
  }
};

export const setDrive = (next: typeof drive): void => {
  drive = next;
};

export function useHomeRepoPods(): void {
  let template: string;

  beforeAll(() => {
    template = root = mkdtempSync(join(tmpdir(), 'harmonic-home-pods-template-'));
    createRepos();
  });
  afterAll(() => {
    rmSync(template, { recursive: true, force: true });
  });
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'harmonic-home-pods-'));
    cpSync(template, root, { recursive: true });
    for (const name of NAMES) {
      git(live(name), 'remote', 'set-url', 'origin', upstream(name));
      git(live(name), 'update-index', '-q', '--refresh');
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
}
