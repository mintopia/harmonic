import { Git } from './git.js';

export const CHANGED_REPOS_ENV = 'HARMONIC_CHANGED_REPOS';

export const changedReposEnv = (paths: readonly string[]): Record<string, string> => ({ [CHANGED_REPOS_ENV]: paths.join(' ') });

/** `oid` is null for a repo that had no commits. */
export async function changedSince(dir: string, oid: string | null): Promise<boolean> {
  return (await Git.headOid(dir)) !== oid || (await Git.isDirty(dir));
}

/** Once merged, a branch has no commits its base lacks, so its merge commit is what shows it changed anything. */
export async function branchChanged(dir: string, base: string, branch: string): Promise<boolean> {
  return (await Git.commitCount(dir, branch, '--not', base)) > 0 || (await Git.taskMergeCommit(dir, base, branch)) !== null;
}
