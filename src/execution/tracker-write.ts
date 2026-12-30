import { relative } from 'node:path';
import { logger } from '../logger.js';
import type { TrackerAdapter, TrackerLifecycleWrite, TrackerRef } from '../tracker/adapter.js';
import { Git } from './git.js';
import { withBaseCheckoutLock } from './repo-lock.js';

export interface TrackerWriteCommit {
  oid: string;
  paths: string[];
}

/** A file-backed tracker's edit is committed under the base-checkout lock, so it never races a merge or lingers as a dirty file (ADR-0004). */
export async function writeToTracker(
  adapter: Pick<TrackerAdapter, 'persistsInWorkingTree'>,
  target: { repoDir: string; ref: TrackerRef; message: string },
  write: () => Promise<TrackerLifecycleWrite | void>,
): Promise<TrackerWriteCommit | null> {
  if (!adapter.persistsInWorkingTree) {
    await write();
    return null;
  }
  const { repoDir, ref, message } = target;
  return withBaseCheckoutLock(repoDir, async () => {
    const changed = (await write())?.changedPaths ?? [];
    const ignored = await Git.ignoredPaths(repoDir, changed.map((path) => relative(repoDir, path)));
    const paths = changed.filter((path) => !ignored.has(relative(repoDir, path)));
    const oid = await Git.commitPaths(repoDir, paths, message);
    if (oid === null) return null;
    logger.info('tracker: committed lifecycle change to base', { 'tracker.ref': ref, 'tracker.paths': paths.length, 'repo.dir': repoDir });
    return { oid, paths };
  });
}
