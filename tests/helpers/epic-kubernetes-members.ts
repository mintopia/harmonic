import { execFileSync } from 'node:child_process';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PodExecOptions, PodExecResult } from '../../src/execution/kubernetes-pods.js';
import { createRepositoryProxy } from '../../src/repository-proxy/server.js';
import { trackerRef } from '../../src/tracker/adapter.js';
import { FakePodApi } from '../fake-pod-api.js';
import { cancelRunningTasks, inBlock, startServer, stubHarness, waitFor, type TestServer } from '../helpers.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const commitFile = (dir: string, file: string, content = `${file}\n`): string => {
  writeFileSync(join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `write ${file}`);
  return git(dir, 'rev-parse', 'HEAD');
};

export const API = 'services/api';
const EPIC = 'epic/0';
const EPIC_REF = trackerRef('0');
const POD_ROOT = '/workspace';

class HostDirPodApi extends FakePodApi {
  beforeCommand: (script: string) => void = () => undefined;

  constructor(private readonly root: string) {
    super();
  }

  override async exec(namespace: string, pod: string, argv: string[], options: PodExecOptions): Promise<PodExecResult> {
    this.beforeCommand(argv.at(-1)!);
    const onHost = (path: string): string => path.replaceAll(POD_ROOT, join(this.root, pod));
    mkdirSync(join(this.root, pod), { recursive: true });
    const env = Object.fromEntries(Object.entries(options.env ?? {}).map(([name, value]) => [name, onHost(value)]));
    return super.exec(namespace, pod, argv, { ...options, env, ...(options.cwd === undefined ? {} : { cwd: onHost(options.cwd) }) });
  }
}

const commitIn = (path: string, file: string): string => `(cd ${path} && echo ${file} > ${file} && git add ${file} && git commit -qm ${file})`;

const podMember = (work: string): string => `name: member
description: test
runs_on: k8s
steps:
${inBlock(`  - id: work
    run: ${JSON.stringify(work)}
  - id: rebase
    uses: rebase
`)}  - id: merge
    uses: merge
cleanup:
  - id: cleanup
    uses: cleanup
`;

const localMember = (paths: readonly string[], file: string): string => {
  const scenario = {
    writeFiles: Object.fromEntries(paths.map((path) => [`${path}/${file}`, `${file}\n`])),
    commit: false,
    gitExec: paths.flatMap((path) => [['-C', path, 'add', file], ['-C', path, '-c', 'user.name=Agent', '-c', 'user.email=agent@example.com', 'commit', '-q', '-m', file]]),
  };
  return `name: member
description: test
steps:
${inBlock(`  - id: before
    run: test -f one.txt || test ${file} = one.txt
  - id: work
    uses: agent
    with:
      prompt: '${JSON.stringify(scenario)}'
`)}  - id: merge
    uses: merge
cleanup:
  - id: cleanup
    uses: cleanup
`;
};

const epicWorkflow = (check: string): string => `name: whole
description: test
subject: epic
steps:
${inBlock(`  - id: verify
    run: ${JSON.stringify(check)}
`)}  - id: merge
    uses: merge
cleanup:
  - id: cleanup
    uses: cleanup
`;

export const describeEpicKubernetesMembers = (workspace: string, childPaths: readonly string[]): void => {
  describe(`Epic Members in Kubernetes, in a Workspace ${workspace} (#1072)`, () => {
    let root: string;
    let home: string;
    let server: TestServer;
    let proxy: Server;
    let pods: HostDirPodApi;
    let workspaceId: number;

    const repoPaths = ['.', ...childPaths];
    const baseOf = (path: string): string => (path === '.' ? 'main' : 'trunk');
    const live = (path: string): string => join(home, path);
    const upstream = (path: string): string => join(root, 'remotes', `${path === '.' ? 'home' : 'api'}.git`);
    const originTip = (path: string, branch = EPIC): string => git(root, 'ls-remote', upstream(path), `refs/heads/${branch}`).split(/\s/)[0]!;
    const localTip = (path: string, branch = EPIC): string => git(live(path), 'rev-parse', `refs/heads/${branch}`);
    const hasLocalEpic = (path: string): boolean => git(live(path), 'branch', '--list', EPIC) !== '';
    const workIn = (file: string): string => repoPaths.map((path) => commitIn(path, file)).join(' && ');

    const reconcile = (): Promise<void> => server.app.ctx.trackerManager.reconcileEpics();
    const poll = async (): Promise<void> => {
      await server.app.ctx.trackerManager.pollNow(workspaceId);
      await reconcile();
    };
    const save = async (name: string, text: string): Promise<void> => {
      const saved = await server.api('PUT', `/api/workflows/${name}`, { text });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    };
    const memberId = async (title: string): Promise<number> => (await server.app.ctx.tasks.list({ workspaceId })).find(({ trackerTitle }) => trackerTitle === title)!.id;
    const runMember = async (title: string, workflow: string): Promise<number> => {
      await save('member', workflow);
      const id = await memberId(title);
      const started = await server.api('POST', `/api/tasks/${id}/run`);
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      return id;
    };
    const done = (id: number): Promise<unknown> =>
      waitFor(async () => {
        const task = await server.app.ctx.tasks.get(id);
        if (task.state === 'escalated') throw new Error(`escalated: ${task.escalationReason}`);
        return task.state === 'done' ? true : undefined;
      }, { timeoutMs: 30_000 });
    const epic = async () => (await server.app.ctx.epicService.epicDetail(workspaceId, EPIC_REF))!;
    const integrate = async (): Promise<void> => {
      await reconcile();
      await waitFor(async () => ((await epic()).integrate.inFlight ? undefined : true), { timeoutMs: 30_000 });
    };
    const branchSteps = async (): Promise<string[]> =>
      (await epic()).timelineEvents.flatMap(({ step }) => (step.step === 'branch-published' || step.step === 'branch-unpublished' ? [`${step.step} ${('repo' in step && step.repo) || '.'}`] : []));

    beforeEach(async () => {
      root = realpathSync(mkdtempSync(join(tmpdir(), 'harmonic-epic-k8s-')));
      home = join(root, 'home');
      mkdirSync(join(root, 'remotes'));
      for (const path of repoPaths) {
        git(root, 'init', '-q', '--bare', '-b', baseOf(path), upstream(path));
        git(root, 'clone', '-q', upstream(path), live(path));
        git(live(path), 'checkout', '-q', '-B', baseOf(path));
        if (path === '.') {
          mkdirSync(join(home, 'docs/agents'), { recursive: true });
          mkdirSync(join(home, 'tickets/issues'), { recursive: true });
          writeFileSync(join(home, 'docs/agents/issue-tracker.md'), '# Issue tracker: local-markdown\nPath: tickets\n');
          writeFileSync(join(home, 'tickets/spec.md'), '# Whole thing\n\nBoth members work together.\n');
          writeFileSync(join(home, 'tickets/issues/01-one.md'), '# 01 — First member\n**Status:** ready-for-agent\n');
          writeFileSync(join(home, 'tickets/issues/02-two.md'), '# 02 — Second member\n**Status:** ready-for-agent\n');
          writeFileSync(join(home, '.gitignore'), childPaths.map((child) => `/${child}/\n`).join(''));
        }
        commitFile(live(path), 'shared.txt', 'base\n');
        git(live(path), 'push', '-q', 'origin', baseOf(path));
      }
      pods = new HostDirPodApi(join(root, 'pods'));
      server = await startServer(stubHarness(), { dataDir: join(root, 'data'), podApiFactory: () => pods });
      workspaceId = (await server.app.ctx.workspaces.list())[0]!.id;
      const target = { name: 'k8s', authMethod: 'in-cluster', namespace: 'agents', defaultImage: 'img', cpu: '1', memory: '1Gi', concurrencyLimit: 2, repositoryProxyUrl: 'http://pending.invalid' };
      expect((await server.api('POST', '/api/execution-targets', target)).status).toBe(201);
      const { key } = (await server.api('POST', '/api/execution-targets/k8s/rotate-proxy-key')).body;
      proxy = createRepositoryProxy({ key });
      await new Promise<void>((listening) => proxy.listen(0, '127.0.0.1', listening));
      expect((await server.api('PATCH', '/api/execution-targets/k8s', { repositoryProxyUrl: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` })).status).toBe(200);
      await save('member', podMember('true'));
      await save('whole', epicWorkflow(repoPaths.map((path) => `test -f ${path}/one.txt && test -f ${path}/two.txt`).join(' && ')));
      await server.app.ctx.settingsStore.updateGlobal({ maxAttempts: 1 });
      await server.app.ctx.workspaces.update(workspaceId, { workingDir: home, isolationMode: 'worktree', codeRepository: 'git', workflow: 'member', epicWorkflow: 'whole', trackerEnabled: true, trackerPollIntervalSeconds: 3600 });
      await server.app.ctx.trackerManager.sync();
      await poll();
    });
    afterEach(async () => {
      await cancelRunningTasks(server);
      await server.close();
      proxy.close();
      rmSync(root, { recursive: true, force: true });
    });

    it('runs a pod Member then a local one, integrates both, and removes the Epic branch from origin', async () => {
      expect(repoPaths.map((path) => originTip(path))).toEqual(repoPaths.map(() => ''));

      await done(await runMember('First member', podMember(workIn('one.txt'))));
      for (const path of repoPaths) {
        expect(git(upstream(path), 'show', `${EPIC}:one.txt`)).toBe('one.txt');
        expect(localTip(path)).toBe(originTip(path));
        expect(originTip(path, baseOf(path))).toBe(localTip(path, baseOf(path)));
      }
      expect((await branchSteps()).sort()).toEqual(repoPaths.map((path) => `branch-published ${path}`).sort());

      await done(await runMember('Second member', localMember(repoPaths, 'two.txt')));
      await integrate();
      for (const path of repoPaths) {
        expect(git(live(path), 'show', `${baseOf(path)}:one.txt`)).toBe('one.txt');
        expect(git(live(path), 'show', `${baseOf(path)}:two.txt`)).toBe('two.txt');
        expect(hasLocalEpic(path)).toBe(false);
        expect(originTip(path)).toBe('');
      }
      expect((await branchSteps()).filter((step) => step.startsWith('branch-unpublished')).sort()).toEqual(repoPaths.map((path) => `branch-unpublished ${path}`).sort());
    });

    it('shows a pod the commits that reached the local Epic branch while it worked', async () => {
      await done(await runMember('First member', localMember(repoPaths, 'one.txt')));
      expect(repoPaths.map((path) => originTip(path))).toEqual(repoPaths.map(() => ''));

      let moved = false;
      pods.beforeCommand = (script) => {
        if (moved || !script.includes('two.txt')) return;
        moved = true;
        for (const path of repoPaths) {
          git(live(path), 'switch', '-q', EPIC);
          commitFile(live(path), 'late.txt');
          git(live(path), 'switch', '-q', baseOf(path));
        }
      };
      await done(await runMember('Second member', podMember(workIn('two.txt'))));
      for (const path of repoPaths) {
        const files = git(upstream(path), 'ls-tree', '--name-only', EPIC).split('\n');
        expect(files).toEqual(expect.arrayContaining(['one.txt', 'late.txt', 'two.txt']));
        expect(localTip(path)).toBe(originTip(path));
      }
    });

    it('integrates work the local branch missed when a crash followed the push', async () => {
      await done(await runMember('First member', podMember(workIn('one.txt'))));
      const beforeSecond = repoPaths.map((path) => localTip(path));
      await done(await runMember('Second member', podMember(workIn('two.txt'))));
      repoPaths.forEach((path, index) => git(live(path), 'update-ref', `refs/heads/${EPIC}`, beforeSecond[index]!));

      await integrate();
      for (const path of repoPaths) {
        expect(git(live(path), 'show', `${baseOf(path)}:two.txt`)).toBe('two.txt');
        expect(originTip(path)).toBe('');
      }
    });

    it('holds the Epic back while its local and origin branches conflict, and integrates once they are merged', async () => {
      await done(await runMember('First member', podMember(workIn('one.txt'))));
      await done(await runMember('Second member', podMember(workIn('two.txt'))));
      const path = repoPaths.at(-1)!;
      const base = localTip(path, baseOf(path));
      git(live(path), 'update-ref', `refs/heads/${EPIC}`, base);
      git(live(path), 'switch', '-q', EPIC);
      commitFile(live(path), 'one.txt', 'mine\n');
      git(live(path), 'switch', '-q', baseOf(path));

      await integrate();
      expect(hasLocalEpic(path)).toBe(true);
      expect(localTip(path, baseOf(path))).toBe(base);
      expect(originTip(path)).not.toBe('');

      git(live(path), 'switch', '-q', EPIC);
      git(live(path), 'merge', '-q', '-X', 'theirs', '--no-edit', `origin/${EPIC}`);
      git(live(path), 'switch', '-q', baseOf(path));
      await integrate();
      expect(git(live(path), 'show', `${baseOf(path)}:two.txt`)).toBe('two.txt');
      expect(originTip(path)).toBe('');
    });

    it('retires the local Epic branch even when origin refuses to delete its copy', async () => {
      await done(await runMember('First member', podMember(workIn('one.txt'))));
      await done(await runMember('Second member', podMember(workIn('two.txt'))));
      for (const path of repoPaths) git(upstream(path), 'config', 'receive.denyDeletes', 'true');

      await integrate();
      for (const path of repoPaths) {
        expect(hasLocalEpic(path)).toBe(false);
        expect(originTip(path)).not.toBe('');
      }
      expect((await branchSteps()).filter((step) => step.startsWith('branch-unpublished'))).toEqual([]);
    });

    it('never touches origin for an Epic whose Members all run locally', async () => {
      for (const path of repoPaths) git(live(path), 'push', '-q', 'origin', `${EPIC}:refs/heads/${EPIC}`);
      const pushed = repoPaths.map((path) => originTip(path));
      await done(await runMember('First member', localMember(repoPaths, 'one.txt')));
      await done(await runMember('Second member', localMember(repoPaths, 'two.txt')));
      await integrate();
      for (const path of repoPaths) expect(git(live(path), 'show', `${baseOf(path)}:two.txt`)).toBe('two.txt');
      expect(repoPaths.map((path) => originTip(path))).toEqual(pushed);
      expect(await branchSteps()).toEqual([]);
    });

    it('leaves the Epic unpublished when origin refuses the push, and publishes it on a later run', async () => {
      const refusing = repoPaths.map((path) => join(upstream(path), 'hooks', 'pre-receive'));
      for (const hook of refusing) writeFileSync(hook, '#!/bin/sh\necho "epic branches are protected" >&2\nexit 1\n', { mode: 0o755 });
      await save('member', podMember(workIn('one.txt')));
      const id = await memberId('First member');
      const refused = await server.api('POST', `/api/tasks/${id}/run`);
      expect(refused.status, JSON.stringify(refused.body)).toBeLessThan(500);
      const task = await waitFor(async () => {
        const current = await server.app.ctx.tasks.get(id);
        return current.state === 'working' ? undefined : current;
      });
      expect(task.state).toBe('ready');
      expect(await branchSteps()).toEqual([]);

      for (const hook of refusing) rmSync(hook);
      await done(await runMember('First member', podMember(workIn('one.txt'))));
      expect((await branchSteps()).sort()).toEqual(repoPaths.map((path) => `branch-published ${path}`).sort());
    });

    it('escalates rather than adopting an origin branch with commits Harmonic never published', async () => {
      const path = repoPaths.at(-1)!;
      const theirs = join(root, 'colleague');
      git(root, 'clone', '-q', upstream(path), theirs);
      git(theirs, 'switch', '-q', '-c', EPIC);
      const tip = commitFile(theirs, 'theirs.txt');
      git(theirs, 'push', '-q', 'origin', EPIC);

      const id = await memberId('First member');
      await save('member', podMember(workIn('one.txt')));
      await server.api('POST', `/api/tasks/${id}/run`);
      const task = await waitFor(async () => {
        const current = await server.app.ctx.tasks.get(id);
        return current.state === 'escalated' ? current : undefined;
      });
      expect(task.escalationReason).toContain(`${EPIC}${path === '.' ? '' : ` in Child Repo ${path}`} already exists on origin`);
      expect(originTip(path)).toBe(tip);
      expect(git(live(path), 'ls-tree', '--name-only', EPIC)).not.toContain('theirs.txt');
    });

    it('does not publish a branch for a Task that is not an Epic Member', async () => {
      for (const path of repoPaths) {
        git(live(path), 'branch', 'epic/mine', baseOf(path));
        git(live(path), 'push', '-q', 'origin', 'epic/mine');
      }
      const pushed = originTip('.', 'epic/mine');
      git(home, 'switch', '-q', 'epic/mine');
      commitFile(home, 'unpushed.txt');
      git(home, 'switch', '-q', 'main');

      await save('member', podMember('true'));
      const created = await server.api('POST', '/api/tasks', { prompt: 'p', state: 'ready', isolationMode: 'worktree', workflow: 'member', baseBranch: 'epic/mine' });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect((await server.api('POST', `/api/tasks/${created.body.id}/run`)).status).toBe(201);
      await done(created.body.id);
      expect(git(upstream('.'), 'ls-tree', '--name-only', 'epic/mine')).not.toContain('unpushed.txt');
      expect(git(upstream('.'), 'merge-base', '--is-ancestor', pushed, 'epic/mine')).toBe('');
    });
  });
};
