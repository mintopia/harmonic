import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectChildRepos, ignoreLineFor, type DetectedChildRepo } from '../src/repository/child-repos.js';
import { startServer, type TestServer } from './helpers.js';

const tempDirs: string[] = [];
const servers: TestServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'protocol.file.allow=always', ...args], { encoding: 'utf8' });

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'harmonic-child-repos-'));
  tempDirs.push(dir);
  return dir;
};

const initRepo = (dir: string, path: string, { branch = 'main', unborn = false }: { branch?: string; unborn?: boolean } = {}): string => {
  const repo = join(dir, path);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', branch);
  if (!unborn) git(repo, 'commit', '-q', '--allow-empty', '-m', 'initial');
  return repo;
};

const homeRepo = (gitignore?: string): string => {
  const home = initRepo(tempDir(), 'home');
  if (gitignore !== undefined) writeFileSync(join(home, '.gitignore'), gitignore);
  return home;
};

const detach = (repo: string): void => {
  git(repo, 'checkout', '-q', '--detach');
};

const usable = (path: string, branch = 'main'): DetectedChildRepo => ({ path, branch, problems: [] });

interface Scenario {
  name: string;
  gitignore?: string;
  build: (home: string) => void;
  expected: DetectedChildRepo[];
}

const scenarios: Scenario[] = [
  { name: 'finds a repo nested at depth', gitignore: '/a/\n', build: (home) => void initRepo(home, 'a/b/c'), expected: [usable('a/b/c')] },
  {
    name: 'reports repos sorted by path',
    gitignore: '/z/\n/a/\n/m/\n',
    build: (home) => ['z', 'a', 'm'].forEach((path) => initRepo(home, path)),
    expected: [usable('a'), usable('m'), usable('z')],
  },
  {
    name: 'skips a submodule with a .git file',
    build: (home) => {
      const upstream = initRepo(tempDir(), 'upstream');
      git(home, 'submodule', 'add', '-q', upstream, 'vendor/lib');
    },
    expected: [],
  },
  {
    name: 'skips a submodule with an embedded .git directory',
    build: (home) => {
      initRepo(home, 'embedded');
      git(home, 'add', 'embedded');
    },
    expected: [],
  },
  {
    name: 'skips a linked worktree of the Home Repo',
    gitignore: '/wt/\n',
    build: (home) => void git(home, 'worktree', 'add', '-q', '-b', 'side', join(home, 'wt')),
    expected: [],
  },
  { name: 'skips node_modules', gitignore: '/node_modules/\n', build: (home) => void initRepo(home, 'node_modules/dep'), expected: [] },
  {
    name: 'does not count a repo inside a Child Repo',
    gitignore: '/outer/\n',
    build: (home) => {
      initRepo(home, 'outer');
      initRepo(home, 'outer/inner');
    },
    expected: [usable('outer')],
  },
  {
    name: 'does not follow symlinks',
    gitignore: '/link/\n/loop/\n',
    build: (home) => {
      const elsewhere = initRepo(tempDir(), 'elsewhere');
      symlinkSync(elsewhere, join(home, 'link'));
      symlinkSync(home, join(home, 'loop'));
    },
    expected: [],
  },
  { name: 'accepts an ignore rule on a parent folder', gitignore: '/tools/*\n', build: (home) => void initRepo(home, 'tools/x'), expected: [usable('tools/x')] },
  {
    name: 'accepts an ignore rule from a nested .gitignore',
    build: (home) => {
      initRepo(home, 'group/x');
      writeFileSync(join(home, 'group/.gitignore'), 'x/\n');
    },
    expected: [usable('group/x')],
  },
  {
    name: 'accepts an ignore rule from info/exclude',
    build: (home) => {
      initRepo(home, 'x');
      appendFileSync(join(home, '.git/info/exclude'), '/x/\n');
    },
    expected: [usable('x')],
  },
  {
    name: 'reports a detached HEAD with no branch',
    gitignore: '/x/\n',
    build: (home) => detach(initRepo(home, 'x')),
    expected: [{ path: 'x', branch: null, problems: [{ kind: 'detached-head' }] }],
  },
  {
    name: 'reports both problems at once',
    build: (home) => detach(initRepo(home, 'x')),
    expected: [{ path: 'x', branch: null, problems: [{ kind: 'not-ignored', ignoreLine: '/x/' }, { kind: 'detached-head' }] }],
  },
  {
    name: 'reports whitespace in a parent folder name',
    gitignore: '/my tools/\n',
    build: (home) => void initRepo(home, 'my tools/x'),
    expected: [{ path: 'my tools/x', branch: 'main', problems: [{ kind: 'whitespace-in-path' }] }],
  },
  {
    name: 'reports a tab in the path',
    gitignore: '/a\\\tb/\n',
    build: (home) => void initRepo(home, 'a\tb'),
    expected: [{ path: 'a\tb', branch: 'main', problems: [{ kind: 'whitespace-in-path' }] }],
  },
  {
    name: 'reports all three problems in order',
    build: (home) => detach(initRepo(home, 'a b')),
    expected: [{ path: 'a b', branch: null, problems: [{ kind: 'not-ignored', ignoreLine: '/a b/' }, { kind: 'detached-head' }, { kind: 'whitespace-in-path' }] }],
  },
  { name: 'names the branch of an unborn repo', gitignore: '/x/\n', build: (home) => void initRepo(home, 'x', { branch: 'trunk', unborn: true }), expected: [usable('x', 'trunk')] },
  {
    name: 'keeps descending past a .git directory that is not a repo',
    gitignore: '/hollow/\n',
    build: (home) => {
      mkdirSync(join(home, 'hollow/.git'), { recursive: true });
      initRepo(home, 'hollow/real');
    },
    expected: [usable('hollow/real')],
  },
  {
    name: 'drops a broken clone instead of reporting the Home Repo branch',
    gitignore: '/broken/\n',
    build: (home) => {
      mkdirSync(join(home, 'broken/.git'), { recursive: true });
      writeFileSync(join(home, 'broken/.git/HEAD'), 'ref: refs/heads/main\n');
    },
    expected: [],
  },
];

describe('detectChildRepos', () => {
  it.each(scenarios)('$name', async ({ gitignore, build, expected }) => {
    const home = homeRepo(gitignore);
    build(home);
    expect(await detectChildRepos(home)).toEqual(expected);
  });

  it('finds nothing when the Working Directory is not itself a repo', async () => {
    const folder = tempDir();
    initRepo(folder, 'clone');
    expect(await detectChildRepos(folder)).toEqual([]);
  });

  it('treats a .git file at the top (a linked worktree as Home Repo) as a repo', async () => {
    const home = homeRepo('/x/\n');
    const linked = join(tempDir(), 'linked');
    git(home, 'worktree', 'add', '-q', '-b', 'side', linked);
    initRepo(linked, 'x');
    writeFileSync(join(linked, '.gitignore'), '/x/\n');
    expect(await detectChildRepos(linked)).toEqual([usable('x')]);
  });

  it('propagates a real git error from the ignore check', async () => {
    const home = homeRepo();
    initRepo(home, 'x');
    writeFileSync(join(home, '.git/config'), '[broken\n');
    await expect(detectChildRepos(home)).rejects.toThrow(/bad config/);
  });
});

describe('ignoreLineFor', () => {
  it.each([
    ['services/api', '/services/api/'],
    ['we*ird?[1]', '/we\\*ird\\?\\[1]/'],
    ['back\\slash', '/back\\\\slash/'],
  ])('%s -> %s', (path, line) => {
    expect(ignoreLineFor(path)).toBe(line);
  });
});

describe('the ignore line for a Child Repo that is not ignored', () => {
  it.each(['plain', 'sp ace/gl[ob]*?', ':colon', 'café/ünï', '#hash', '!bang', 'trailing /x'])('makes %j usable once appended', async (path) => {
    const home = homeRepo('# keep me');
    initRepo(home, path);
    const before = await detectChildRepos(home);
    const whitespace = /\s/.test(path) ? [{ kind: 'whitespace-in-path' }] : [];
    expect(before).toEqual([{ path, branch: 'main', problems: [{ kind: 'not-ignored', ignoreLine: ignoreLineFor(path) }, ...whitespace] }]);
    const gitignore = join(home, '.gitignore');
    const bytes = readFileSync(gitignore);
    await detectChildRepos(home);
    expect(readFileSync(gitignore).equals(bytes)).toBe(true);
    appendFileSync(gitignore, `\n${ignoreLineFor(path)}\n`);
    expect(await detectChildRepos(home)).toEqual([{ ...usable(path), problems: whitespace }]);
  });

  it('does not create a .gitignore', async () => {
    const home = homeRepo();
    initRepo(home, 'x');
    await detectChildRepos(home);
    expect(() => readFileSync(join(home, '.gitignore'))).toThrow(/ENOENT/);
  });
});

describe('event loop', () => {
  it('lets other work run while walking a tree of many directories', async () => {
    const home = homeRepo('/wide/\n');
    const directories = 400;
    for (let i = 0; i < directories; i++) mkdirSync(join(home, 'wide', `d${i}`, 'inner'), { recursive: true });
    initRepo(home, 'wide/d399/inner/clone');

    let ticks = 0;
    let running = true;
    const ticker = (async () => {
      while (running) {
        await new Promise((resolve) => setImmediate(resolve));
        ticks++;
      }
    })();
    const repos = await detectChildRepos(home, { budgetMs: 0 });
    running = false;
    await ticker;

    expect(repos.map((repo) => repo.path)).toEqual(['wide/d399/inner/clone']);
    expect(ticks).toBeGreaterThanOrEqual(directories);
  });
});

describe('Child Repo settings through the API', () => {
  const workspaceWith = async (server: TestServer, name: string, repos: string[]) => {
    const home = homeRepo(repos.map((path) => `/${path}/`).join('\n'));
    for (const path of repos) initRepo(home, path);
    const created = await server.api('POST', '/api/workspaces', { name, workingDir: home });
    expect(created.status).toBe(201);
    return created.body.id as number;
  };
  const start = async (opts: Parameters<typeof startServer>[1] = {}) => {
    const server = await startServer(undefined, opts);
    servers.push(server);
    return server;
  };
  const disabledIn = async (server: TestServer, id: number) =>
    (await server.api('GET', `/api/workspaces/${id}`)).body.disabledChildRepos;

  let shared: Promise<TestServer> | undefined;
  const sharedDirs: string[] = [];
  const sharedWorkspace = async (name: string, repos: string[]) => {
    const server = await (shared ??= startServer());
    const id = await workspaceWith(server, name, repos);
    sharedDirs.push(...tempDirs.splice(0));
    return { server, id };
  };
  let rejections: ReturnType<typeof sharedWorkspace> | undefined;
  const rejectionTarget = () => (rejections ??= sharedWorkspace('rejections', ['a']));
  afterAll(async () => {
    await (await shared)?.close();
    for (const dir of sharedDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('lists every Child Repo on by default', async () => {
    const { server, id } = await sharedWorkspace('listed', ['b', 'a']);
    const { body } = await server.api('GET', `/api/workspaces/${id}/child-repos`);
    expect(body).toEqual({
      childRepos: [
        { path: 'a', branch: 'main', problems: [], detectedCodeRepository: null },
        { path: 'b', branch: 'main', problems: [], detectedCodeRepository: null },
      ],
    });
    expect(await disabledIn(server, id)).toBeNull();
  });

  it('detects each Child Repo\'s forge from its origin, null without one', async () => {
    const { server, id } = await sharedWorkspace('forges', ['a', 'b']);
    const wd = (await server.api('GET', `/api/workspaces/${id}`)).body.workingDir as string;
    git(join(wd, 'a'), 'remote', 'add', 'origin', 'https://github.com/octo/api.git');
    const { body } = await server.api('GET', `/api/workspaces/${id}/child-repos`);
    expect(body.childRepos.map((r: { path: string; detectedCodeRepository: string | null }) => [r.path, r.detectedCodeRepository])).toEqual([
      ['a', 'github'],
      ['b', null],
    ]);
  });

  it('round-trips childCodeRepositories per Workspace and clears with null', async () => {
    const { server, id: first } = await sharedWorkspace('forge-kinds-first', ['a']);
    const { id: second } = await sharedWorkspace('forge-kinds-second', ['a']);
    const patched = await server.api('PATCH', `/api/workspaces/${first}`, { childCodeRepositories: { a: 'forgejo' } });
    expect(patched.status).toBe(200);
    expect(patched.body.childCodeRepositories).toEqual({ a: 'forgejo' });
    expect((await server.api('GET', `/api/workspaces/${second}`)).body.childCodeRepositories).toBeNull();
    await server.api('PATCH', `/api/workspaces/${first}`, { childCodeRepositories: null });
    expect((await server.api('GET', `/api/workspaces/${first}`)).body.childCodeRepositories).toBeNull();
  });

  it.each([
    ['a bad kind', { a: 'bitbucket' }],
    ['a bad path', { '../x': 'github' }],
    ['a trailing slash path', { 'a/': 'github' }],
    ['an array', ['github']],
  ])('rejects childCodeRepositories with %s with 400', async (_name, value) => {
    const { server, id } = await rejectionTarget();
    expect((await server.api('PATCH', `/api/workspaces/${id}`, { childCodeRepositories: value })).status).toBe(400);
  });

  it('switches one off, keeps it per Workspace, and clears with null', async () => {
    const { server, id: first } = await sharedWorkspace('switches-first', ['a', 'b']);
    const { id: second } = await sharedWorkspace('switches-second', ['a', 'b']);
    const patched = await server.api('PATCH', `/api/workspaces/${first}`, { disabledChildRepos: ['a'] });
    expect(patched.status).toBe(200);
    expect(patched.body.disabledChildRepos).toEqual(['a']);
    expect(await disabledIn(server, first)).toEqual(['a']);
    expect(await disabledIn(server, second)).toBeNull();
    await server.api('PATCH', `/api/workspaces/${first}`, { disabledChildRepos: null });
    expect(await disabledIn(server, first)).toBeNull();
  });

  it('survives a restart on the same data directory', async () => {
    const dataDir = tempDir();
    const first = await start({ dataDir });
    const id = await workspaceWith(first, 'home', ['a', 'b']);
    await first.api('PATCH', `/api/workspaces/${id}`, { disabledChildRepos: ['b'] });
    await first.app.close();
    servers.splice(servers.indexOf(first), 1);
    const second = await start({ dataDir });
    expect(await disabledIn(second, id)).toEqual(['b']);
  });

  it.each([
    ['a string', 'a'],
    ['a parent path', ['../x']],
    ['a dot path', ['./a']],
    ['a trailing slash', ['a/']],
    ['a backslash', ['a\\b']],
    ['an empty path', ['']],
    ['a non-string entry', [1]],
  ])('rejects %s with 400', async (_name, value) => {
    const { server, id } = await rejectionTarget();
    expect((await server.api('PATCH', `/api/workspaces/${id}`, { disabledChildRepos: value })).status).toBe(400);
  });

  it('answers 404 for an unknown Workspace', async () => {
    const { server } = await rejectionTarget();
    expect((await server.api('GET', '/api/workspaces/9999/child-repos')).status).toBe(404);
  });
});
