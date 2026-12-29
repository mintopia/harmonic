import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bestEffort } from '../error-handling.js';
import { forEachYielding } from '../reliability/yield.js';
import { Git } from './git.js';
import { assertOwnRepo, childWorktree, namingChildRepo, unlinkSymlinks } from './task-worktree.js';

export interface BaseCheckout {
  homeDir: string;
  homeBase: string;
  children: readonly { path: string; base: string }[];
}

/** Calls `run` with a temporary checkout holding every repo, detached at its base, and always removes it. */
export async function withBaseCheckout<T>({ homeDir, homeBase, children }: BaseCheckout, run: (checkout: string) => Promise<T>): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), 'harmonic-post-merge-'));
  const checkout = join(scratch, 'base');
  const added: { repoDir: string; worktreeDir: string }[] = [{ repoDir: homeDir, worktreeDir: checkout }];
  try {
    await Git.addDetachedWorktree(homeDir, checkout, homeBase);
    await forEachYielding(children, async ({ path, base }) => {
      const { repoDir, worktreeDir } = childWorktree(homeDir, checkout, path);
      await namingChildRepo(path, async () => {
        assertOwnRepo(path, repoDir);
        await unlinkSymlinks(checkout, path);
        added.push({ repoDir, worktreeDir });
        await Git.addDetachedWorktree(repoDir, worktreeDir, base);
      });
    });
    return await run(checkout);
  } finally {
    // `rm` goes first: it never follows a symlink the script may have left on the way to a Child Repo.
    await bestEffort(() => rm(scratch, { recursive: true, force: true }), { op: 'baseCheckout.remove', level: 'warn', context: { scratch } });
    await forEachYielding(added, async ({ repoDir, worktreeDir }) => {
      await bestEffort(() => Git.removeRegisteredWorktree(repoDir, worktreeDir), { op: 'baseCheckout.deregister', level: 'warn', context: { repoDir, worktreeDir } });
    });
  }
}
