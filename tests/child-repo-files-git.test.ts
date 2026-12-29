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
type Repo = { state: 'read'; path: string; branch: string | null } | { state: 'failed'; path: string; error: string };

const read = (path: string, branch: string | null): Repo => ({ state: 'read', path, branch });
const onBranch = (repos: Repo[] | undefined, path: string, branch: string): boolean =>
  repos?.some((repo) => repo.state === 'read' && repo.path === path && repo.branch === branch) ?? false;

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
        read('', 'main'),
        read('services/api', 'trunk'),
        read('services/web', 'main'),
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
    expect(await status()).toEqual({ repos: [read('', 'main')], entries: [] });
    git(root, 'checkout', '-q', '--detach');
    expect((await status()).repos).toEqual([read('', null)]);
  });

  it.each([
    { name: 'a Child Repo', broken: 'services/api', readable: { path: '', branch: 'main', file: 'tracked.txt' } },
    { name: 'the Home Repo without Child Repos', broken: '', readable: null },
  ])('reports $name as failed when git cannot read it, and still reads the others', async ({ broken, readable }) => {
    if (readable) writeFileSync(join(root, readable.file), 'changed\n');
    else rmSync(join(root, 'services'), { recursive: true });
    writeFileSync(join(root, broken, '.git/index'), 'corrupt');

    const { repos, entries } = await status();
    expect(repos).toEqual([
      ...(readable ? [read(readable.path, readable.branch)] : []),
      { state: 'failed', path: broken, error: expect.stringContaining('index file') },
    ]);
    expect(entries).toEqual(readable ? [{ path: readable.file, repo: readable.path, indexStatus: '.', worktreeStatus: 'M' }] : []);
  });

  it('reports the Home Repo as failed when its index also stops Child Repos being detected', async () => {
    writeFileSync(join(root, '.git/index'), 'corrupt');
    expect(await status()).toEqual({ repos: [{ state: 'failed', path: '', error: expect.stringContaining('index file') }], entries: [] });
  });

  it("diffs a file against its own repo's HEAD, and shows nothing for an unmodified one", async () => {
    expect(await diff('tracked.txt')).toBeNull();
    expect(await diff('services/api/tracked.txt')).toBeNull();

    writeFileSync(join(api, 'tracked.txt'), 'changed\n');
    expect(await diff('services/api/tracked.txt')).toMatchObject({ additions: 1, deletions: 1 });

    writeFileSync(join(api, 'new.txt'), 'one\ntwo\n');
    expect(await diff('services/api/new.txt')).toMatchObject({ additions: 2, deletions: 0 });
  });

  it('fails the diff instead of showing an all-added file when git cannot read the repo', async () => {
    writeFileSync(join(api, '.git/index'), 'corrupt');
    const response = await server.api('GET', '/api/git/diff?workspaceId=1&path=services/api/tracked.txt');
    expect(response.status).toBe(500);
  });

  it('shows a file as all-added in a repo with no commits yet', async () => {
    const fresh = join(root, 'services/fresh');
    mkdirSync(fresh, { recursive: true });
    git(fresh, 'init', '-q', '-b', 'main');
    writeFileSync(join(fresh, 'new.txt'), 'one\ntwo\n');
    git(fresh, 'add', '.');
    expect(await diff('services/fresh/new.txt')).toMatchObject({ additions: 2, deletions: 0 });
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

  it('keeps pushing live status for other repos while one Child Repo is unreadable', async () => {
    const client = await connectFirehose(server);
    try {
      client.send({ type: 'subscribe_files', workspaceId: 1 });
      const watcher = server.app.ctx.workspaceWatcher;
      await waitFor(async () => watcher.watchCount(1) > 0);
      await watcher.settled();
      const latest = () => client.messages.filter((message) => message.type === 'git_status' && message.workspaceId === 1).at(-1);
      const failed = () => latest()?.repos.some((repo: Repo) => repo.state === 'failed' && repo.path === 'services/api') ?? false;

      const index = readFileSync(join(api, '.git/index'));
      writeFileSync(join(api, '.git/index'), 'corrupt');
      await waitFor(async () => failed());
      writeFileSync(join(root, 'tracked.txt'), 'changed\n');
      await waitFor(async () => latest()?.entries.some((entry: Entry) => entry.path === 'tracked.txt'));
      expect(failed()).toBe(true);

      writeFileSync(join(api, '.git/index'), index);
      await waitFor(async () => onBranch(latest()?.repos, 'services/api', 'trunk'));
    } finally {
      client.close();
    }
  });

  it('keeps pushing Child Repo status while the Home Repo is unreadable', async () => {
    const client = await connectFirehose(server);
    try {
      client.send({ type: 'subscribe_files', workspaceId: 1 });
      const watcher = server.app.ctx.workspaceWatcher;
      await waitFor(async () => watcher.watchCount(1) > 0);
      await watcher.settled();
      const latest = () => client.messages.filter((message) => message.type === 'git_status' && message.workspaceId === 1).at(-1);

      writeFileSync(join(root, '.git/index'), 'corrupt');
      writeFileSync(join(api, 'tracked.txt'), 'changed\n');
      await waitFor(async () => latest()?.entries.some((entry: Entry) => entry.path === 'services/api/tracked.txt'));
      expect(latest()?.repos).toEqual([
        { state: 'failed', path: '', error: expect.stringContaining('index file') },
        read('services/api', 'trunk'),
      ]);
    } finally {
      client.close();
    }
  });

  it('pushes the Home Repo failure when it is already unreadable as the Files page opens', async () => {
    writeFileSync(join(root, '.git/index'), 'corrupt');
    const client = await connectFirehose(server);
    try {
      client.send({ type: 'subscribe_files', workspaceId: 1 });
      await waitFor(async () => client.messages.some((message) => message.type === 'git_status'
        && message.repos.some((repo: Repo) => repo.state === 'failed' && repo.path === '')));
    } finally {
      client.close();
    }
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
      await waitFor(async () => onBranch(latest()?.repos, 'services/api', 'feature'));
      expect(received('fs_changed')).toHaveLength(before);

      const web = join(root, 'services/web');
      initRepo(web);
      await waitFor(async () => latest()?.repos.some((repo: Repo) => repo.path === 'services/web'));
      git(web, 'checkout', '-q', '-b', 'topic');
      await waitFor(async () => onBranch(latest()?.repos, 'services/web', 'topic'));

      rmSync(web, { recursive: true });
      await waitFor(async () => !latest()?.repos.some((repo: Repo) => repo.path === 'services/web'));
      expect(watcher.watchCount(1)).toBe(watchedDirectories.length);
    } finally {
      client.close();
    }
  });
});
