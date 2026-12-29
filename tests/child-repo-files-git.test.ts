import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectFirehose, startServer, waitFor, type TestServer } from './helpers.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });

const initRepo = (dir: string, branch = 'main'): void => {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  writeFileSync(join(dir, 'tracked.txt'), 'original\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'initial');
};

type Entry = { path: string; repo: string; indexStatus: string; worktreeStatus: string };
type Repo = { path: string; branch: string | null };

describe('Files page git in Child Repos (issue #1060)', () => {
  let server: TestServer;
  let root: string;
  let api: string;

  const status = async (): Promise<{ entries: Entry[]; repos: Repo[] }> => {
    const response = await server.api('GET', '/api/git/status?workspaceId=1');
    expect(response.status).toBe(200);
    return response.body;
  };
  const post = (action: string, body: object) => server.api('POST', `/api/git/${action}`, { workspaceId: 1, ...body });
  const diff = async (path: string) => (await server.api('GET', `/api/git/diff?workspaceId=1&path=${encodeURIComponent(path)}`)).body.file;

  beforeAll(async () => {
    server = await startServer({ fileWatcherDebounceMs: 50 });
  });

  afterAll(async () => {
    await server.close();
  });

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'harmonic-child-git-'));
    api = join(root, 'services/api');
    initRepo(root);
    writeFileSync(join(root, '.gitignore'), '/services/\n/detached/\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'ignore');
    initRepo(api, 'trunk');
    const response = await server.api('PATCH', '/api/workspaces/1', { workingDir: root, excludedDirectories: ['.git'], disabledChildRepos: null });
    expect(response.status).toBe(200);
    return () => rmSync(root, { recursive: true, force: true });
  });

  it('reports the Home Repo and every usable Child Repo, including one switched off for Tasks', async () => {
    initRepo(join(root, 'services/web'));
    initRepo(join(root, 'detached'));
    git(join(root, 'detached'), 'checkout', '-q', '--detach');
    writeFileSync(join(root, 'detached/tracked.txt'), 'changed\n');
    writeFileSync(join(root, 'tracked.txt'), 'changed\n');
    writeFileSync(join(api, 'tracked.txt'), 'changed\n');
    writeFileSync(join(root, 'services/web/new.txt'), 'new\n');
    await server.api('PATCH', '/api/workspaces/1', { disabledChildRepos: ['services/api'] });

    expect(await status()).toEqual({
      repos: [
        { path: '', branch: 'main' },
        { path: 'services/api', branch: 'trunk' },
        { path: 'services/web', branch: 'main' },
      ],
      entries: [
        { path: 'tracked.txt', repo: '', indexStatus: '.', worktreeStatus: 'M' },
        { path: 'services/api/tracked.txt', repo: 'services/api', indexStatus: '.', worktreeStatus: 'M' },
        { path: 'services/web/new.txt', repo: 'services/web', indexStatus: '?', worktreeStatus: '?' },
      ],
    });
  });

  it('reports only the Home Repo when there are no Child Repos', async () => {
    rmSync(join(root, 'services'), { recursive: true });
    expect(await status()).toEqual({ repos: [{ path: '', branch: 'main' }], entries: [] });
    git(root, 'checkout', '-q', '--detach');
    expect((await status()).repos).toEqual([{ path: '', branch: null }]);
  });

  it("diffs a file against its own repo's HEAD, and shows nothing for an unmodified one", async () => {
    expect(await diff('tracked.txt')).toBeNull();
    expect(await diff('services/api/tracked.txt')).toBeNull();

    writeFileSync(join(api, 'tracked.txt'), 'changed\n');
    expect(await diff('services/api/tracked.txt')).toMatchObject({ additions: 1, deletions: 1 });

    writeFileSync(join(api, 'new.txt'), 'one\ntwo\n');
    expect(await diff('services/api/new.txt')).toMatchObject({ additions: 2, deletions: 0 });
  });

  it('stages, unstages and discards in the repo that owns each path', async () => {
    writeFileSync(join(root, 'tracked.txt'), 'changed\n');
    writeFileSync(join(api, 'tracked.txt'), 'changed\n');
    writeFileSync(join(api, 'new.txt'), 'new\n');
    const paths = ['tracked.txt', 'services/api/tracked.txt'];

    expect((await post('stage', { paths })).status).toBe(200);
    expect(git(root, 'status', '--porcelain')).toBe('M  tracked.txt\n');
    expect(git(api, 'status', '--porcelain')).toBe('M  tracked.txt\n?? new.txt\n');

    expect((await post('unstage', { paths: ['services/api/tracked.txt'] })).status).toBe(200);
    expect(git(root, 'status', '--porcelain')).toBe('M  tracked.txt\n');
    expect(git(api, 'status', '--porcelain')).toBe(' M tracked.txt\n?? new.txt\n');

    expect((await post('discard', { paths: ['services/api/tracked.txt', 'services/api/new.txt'] })).status).toBe(200);
    expect(git(api, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('changed\n');
  });

  it('never follows a symlink into a repo outside the Working Directory', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'harmonic-child-git-outside-'));
    try {
      initRepo(outside);
      writeFileSync(join(outside, 'tracked.txt'), 'changed\n');
      symlinkSync(outside, join(root, 'link'));
      await post('discard', { paths: ['link/tracked.txt'] });
      await post('stage', { paths: ['link/tracked.txt'] });
      expect(git(outside, 'status', '--porcelain')).toBe(' M tracked.txt\n');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('commits only in the chosen repo', async () => {
    for (const dir of [root, api]) {
      writeFileSync(join(dir, 'tracked.txt'), 'changed\n');
      git(dir, 'add', '.');
    }
    expect((await post('commit', { message: 'Child change', repo: 'services/api' })).status).toBe(200);
    expect(git(api, 'log', '-1', '--format=%s')).toBe('Child change\n');
    expect(git(root, 'log', '-1', '--format=%s')).toBe('ignore\n');
    expect(git(root, 'status', '--porcelain')).toBe('M  tracked.txt\n');

    expect((await post('commit', { message: 'Home change' })).status).toBe(200);
    expect(git(root, 'log', '-1', '--format=%s')).toBe('Home change\n');
  });

  it('refuses to commit in a directory that is not a usable Child Repo', async () => {
    git(api, 'checkout', '-q', '--detach');
    for (const repo of ['services/api', 'services', '../elsewhere', 'missing']) {
      expect((await post('commit', { message: 'nope', repo })).status).toBe(400);
    }
    expect(git(root, 'log', '-1', '--format=%s')).toBe('ignore\n');
  });

  it('pushes status when a Child Repo changes, and ignores the rest of its .git', async () => {
    const client = await connectFirehose(server);
    try {
      client.send({ type: 'subscribe_files', workspaceId: 1 });
      const watcher = server.app.ctx.workspaceWatcher;
      await waitFor(async () => watcher.watchCount(1) > 0);
      await watcher.settled();
      const watchedDirectories = ['.', '.git', 'services', 'services/api', 'services/api/.git'];
      expect(watcher.watchCount(1)).toBe(watchedDirectories.length);

      const received = (type: string) => client.messages.filter((message) => message.type === type && message.workspaceId === 1);
      const latest = () => received('git_status').at(-1);
      const apiEntry = () => latest()?.entries.find((entry: Entry) => entry.path === 'services/api/tracked.txt');

      writeFileSync(join(api, 'tracked.txt'), 'changed\n');
      await waitFor(async () => apiEntry()?.worktreeStatus === 'M');
      expect(apiEntry().repo).toBe('services/api');

      const before = received('fs_changed').length;
      writeFileSync(join(api, '.git/scratch'), 'x');
      git(api, 'add', '.');
      await waitFor(async () => apiEntry()?.indexStatus === 'M');
      git(api, 'checkout', '-q', '-b', 'feature');
      await waitFor(async () => latest()?.repos.some((repo: Repo) => repo.path === 'services/api' && repo.branch === 'feature'));
      expect(received('fs_changed')).toHaveLength(before);

      const web = join(root, 'services/web');
      initRepo(web);
      await waitFor(async () => latest()?.repos.some((repo: Repo) => repo.path === 'services/web'));
      git(web, 'checkout', '-q', '-b', 'topic');
      await waitFor(async () => latest()?.repos.some((repo: Repo) => repo.path === 'services/web' && repo.branch === 'topic'));

      rmSync(web, { recursive: true });
      await waitFor(async () => !latest()?.repos.some((repo: Repo) => repo.path === 'services/web'));
      expect(watcher.watchCount(1)).toBe(watchedDirectories.length);
    } finally {
      client.close();
    }
  });
});
