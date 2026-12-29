import { Git } from './git.js';

export const changedReposEnv = (paths: readonly string[]): Record<string, string> => ({ HARMONIC_CHANGED_REPOS: paths.join(' ') });

export async function changedSince(dir: string, baseOid: string | null): Promise<boolean> {
  return (await Git.headOid(dir)) !== baseOid || (await Git.isDirty(dir));
}

/** Once merged, a branch has no commits its base lacks, so its merge commit is what shows it changed anything. */
export async function branchChanged(dir: string, base: string, branch: string): Promise<boolean> {
  return (await Git.commitCount(dir, branch, '--not', base)) > 0 || (await Git.taskMergeCommit(dir, base, branch)) !== null;
}
