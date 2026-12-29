import { lstat, readdir, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { z } from 'zod';
import { errorMessage, isMissingPath } from '../error-handling.js';
import { Git } from '../execution/git.js';
import { logger } from '../logger.js';
import { forEachYielding, type YieldOptions } from '../reliability/yield.js';

export const childRepoProblemSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('not-ignored'),
      ignoreLine: z.string().meta({ example: '/services/api/' }).describe("The line to add to the Working Directory's root .gitignore."),
    }),
    z.object({ kind: z.literal('detached-head') }),
    z.object({ kind: z.literal('whitespace-in-path') }),
  ])
  .meta({ id: 'ChildRepoProblem' });
export type ChildRepoProblem = z.infer<typeof childRepoProblemSchema>;

export interface DetectedChildRepo {
  path: string;
  branch: string | null;
  problems: ChildRepoProblem[];
}

export const WORKING_DIRECTORY = '';

const NEVER_DESCENDED = new Set(['.git', 'node_modules']);

const GITIGNORE_GLOB = /[\\*?[]/g;

/** The root .gitignore line that ignores `path`, a Working Directory-relative `/`-separated directory. */
export function ignoreLineFor(path: string): string {
  return `/${path.replace(GITIGNORE_GLOB, '\\$&')}/`;
}

const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);

const isDirectoryNotSymlink = (path: string): Promise<boolean> => lstat(path).then((s) => s.isDirectory(), () => false);

const isFile = (path: string): Promise<boolean> => stat(path).then((s) => s.isFile(), () => false);

type RepoKind = 'none' | 'own-git-dir' | 'git-file-pointing-elsewhere';

async function repoKind(dir: string, dotGit: { isDirectory(): boolean } | null | undefined): Promise<RepoKind> {
  if (!dotGit) return 'none';
  if (!dotGit.isDirectory()) return 'git-file-pointing-elsewhere';
  return (await isFile(join(dir, '.git', 'HEAD'))) ? 'own-git-dir' : 'none';
}

async function findCandidates(root: string, yieldOptions?: YieldOptions): Promise<string[]> {
  const candidates: string[] = [];
  const pendingRelativeDirs = [WORKING_DIRECTORY];
  await forEachYielding(
    pendingRelativeDirs,
    async (relative) => {
      const dir = join(root, relative);
      const entries = await readdir(dir, { withFileTypes: true }).catch((err: unknown) => {
        if (!isMissingPath(err)) logger.warn('Child Repo detection skipped an unreadable directory', { dir, error: errorMessage(err) });
        return null;
      });
      if (!entries) return;
      if (relative !== WORKING_DIRECTORY) {
        const kind = await repoKind(dir, entries.find((entry) => entry.name === '.git'));
        if (kind === 'own-git-dir') candidates.push(relative);
        if (kind !== 'none') return;
      }
      for (const entry of entries) {
        if (entry.isDirectory() && !NEVER_DESCENDED.has(entry.name)) pendingRelativeDirs.push(relative === WORKING_DIRECTORY ? entry.name : `${relative}/${entry.name}`);
      }
    },
    yieldOptions,
  );
  return candidates;
}

/** Independent git clones below a Home Repo's Working Directory, sorted by path; `[]` when the Working Directory is not itself a repo. */
export async function detectChildRepos(workingDir: string, yieldOptions?: YieldOptions): Promise<DetectedChildRepo[]> {
  if (!(await exists(join(workingDir, '.git')))) return [];
  const found = await findCandidates(workingDir, yieldOptions);
  const gitlinks = await Git.gitlinkPaths(workingDir, found);
  const repos: { path: string; branch: string | null }[] = [];
  await forEachYielding(
    found.filter((path) => !gitlinks.has(path)),
    async (path) => {
      const head = await Git.childRepoHead(join(workingDir, path));
      if (head.kind !== 'invalid') repos.push({ path, branch: head.kind === 'branch' ? head.name : null });
    },
    yieldOptions,
  );
  const ignored = await Git.ignoredPaths(workingDir, repos.map((repo) => repo.path));
  return repos
    .map(({ path, branch }): DetectedChildRepo => ({
      path,
      branch,
      problems: [
        ...(ignored.has(path) ? [] : [{ kind: 'not-ignored' as const, ignoreLine: ignoreLineFor(path) }]),
        ...(branch === null ? [{ kind: 'detached-head' as const }] : []),
        ...(/\s/.test(path) ? [{ kind: 'whitespace-in-path' as const }] : []),
      ],
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function owningRepo(workingDir: string, path: string): Promise<string> {
  if (!(await exists(join(workingDir, '.git')))) return WORKING_DIRECTORY;
  const parents = path.split('/').filter(Boolean).slice(0, -1);
  for (const [index, name] of parents.entries()) {
    if (NEVER_DESCENDED.has(name)) return WORKING_DIRECTORY;
    const candidate = parents.slice(0, index + 1).join('/');
    const dir = join(workingDir, candidate);
    if (!(await isDirectoryNotSymlink(dir))) return WORKING_DIRECTORY;
    const kind = await repoKind(dir, await lstat(join(dir, '.git')).catch(() => null));
    if (kind === 'none') continue;
    if (kind === 'git-file-pointing-elsewhere' || (await Git.gitlinkPaths(workingDir, [candidate])).has(candidate)) return WORKING_DIRECTORY;
    return (await Git.childRepoHead(dir)).kind === 'invalid' ? WORKING_DIRECTORY : candidate;
  }
  return WORKING_DIRECTORY;
}

export interface OwnedPaths {
  repoDir: string;
  repoRelativePaths: [string, ...string[]];
}

export async function groupPathsByRepo(workingDir: string, paths: readonly string[]): Promise<OwnedPaths[]> {
  const groups = new Map<string, OwnedPaths>();
  await forEachYielding(paths, async (given) => {
    const path = posix.normalize(given);
    const repo = await owningRepo(workingDir, path);
    const relative = repo === WORKING_DIRECTORY ? path : path.slice(repo.length + 1);
    const group = groups.get(repo);
    if (group) group.repoRelativePaths.push(relative);
    else groups.set(repo, { repoDir: join(workingDir, repo), repoRelativePaths: [relative] });
  });
  return [...groups.values()];
}
