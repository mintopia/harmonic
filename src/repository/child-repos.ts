import { lstat, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { Git } from '../execution/git.js';
import { forEachYielding, type YieldOptions } from '../reliability/yield.js';

export const childRepoProblemSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('not-ignored'),
      ignoreLine: z.string().meta({ example: '/services/api/' }).describe("The line to add to the Working Directory's root .gitignore."),
    }),
    z.object({ kind: z.literal('detached-head') }),
  ])
  .meta({ id: 'ChildRepoProblem' });
export type ChildRepoProblem = z.infer<typeof childRepoProblemSchema>;

export interface DetectedChildRepo {
  path: string;
  branch: string | null;
  problems: ChildRepoProblem[];
}

const WORKING_DIRECTORY = '';

const NEVER_DESCENDED = new Set(['.git', 'node_modules']);

const GITIGNORE_GLOB = /[\\*?[]/g;

/** The root .gitignore line that ignores `path`, a Working Directory-relative `/`-separated directory. */
export function ignoreLineFor(path: string): string {
  return `/${path.replace(GITIGNORE_GLOB, '\\$&')}/`;
}

const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);

const isFile = (path: string): Promise<boolean> => stat(path).then((s) => s.isFile(), () => false);

async function findCandidates(root: string, yieldOptions?: YieldOptions): Promise<string[]> {
  const candidates: string[] = [];
  const pendingRelativeDirs = [WORKING_DIRECTORY];
  await forEachYielding(
    pendingRelativeDirs,
    async (relative) => {
      const dir = join(root, relative);
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
      if (!entries) return;
      if (relative !== WORKING_DIRECTORY) {
        const dotGit = entries.find((entry) => entry.name === '.git');
        if (dotGit && !dotGit.isDirectory()) return;
        if (dotGit && (await isFile(join(dir, '.git', 'HEAD')))) {
          candidates.push(relative);
          return;
        }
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
      ],
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
