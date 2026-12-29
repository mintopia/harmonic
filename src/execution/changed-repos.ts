import { Git, remoteTrackingRef } from './git.js';

export const changedReposEnv = (paths: readonly string[]): Record<string, string> => ({ HARMONIC_CHANGED_REPOS: paths.join(' ') });

/** A pod's work forks from the remote base, which the local one may lag behind. */
export async function baseRefs(dir: string, baseBranch: string, ranInPod: boolean): Promise<string[]> {
  const remote = remoteTrackingRef('origin', baseBranch);
  return ranInPod && (await Git.refExists(dir, remote)) ? [baseBranch, remote] : [baseBranch];
}

export async function changedSince(dir: string, baseOid: string | null): Promise<boolean> {
  return (await Git.headOid(dir)) !== baseOid || (await Git.isDirty(dir));
}

/** Once merged, a branch has no commits its base lacks, so its merge commit is what shows it changed anything. */
export async function branchChanged(dir: string, bases: readonly string[], branch: string): Promise<boolean> {
  if ((await Git.commitCount(dir, branch, '--not', ...bases)) > 0) return true;
  for (const base of bases) if ((await Git.taskMergeCommit(dir, base, branch)) !== null) return true;
  return false;
}
