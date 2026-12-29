import { join } from 'node:path';
import { HOME_REPO_PATH, type TaskRepo } from '../db/schema.js';
import type { EpicBranchStep } from '../domain/epic-merge-events.js';
import { errorMessage } from '../error-handling.js';
import { logger } from '../logger.js';
import { forEachYielding } from '../reliability/yield.js';
import { mergeIntoBase } from './branch-merge.js';
import { epicChildRepos, integrationBranchName, parseIntegrationBranch } from './epic-repos.js';
import { Git, remoteTrackingRef } from './git.js';
import { withBaseCheckoutLock } from './repo-lock.js';
import type { TrackerRef } from '../tracker/ref.js';

const REMOTE = 'origin';

const MAX_PUSH_ATTEMPTS = 5;

type RecordBranchStep = (step: EpicBranchStep) => Promise<void> | void;

/** `publish` also pushes an Epic branch `origin` has never had; `published-only` never contacts `origin` for one. */
export type EpicSyncScope = 'publish' | 'published-only';

interface EpicRepoDir {
  path: string;
  dir: string;
}

/** The local and `origin` copies of an Epic branch conflict, so neither can be brought up to the other. */
export class EpicBranchDiverged extends Error {
  constructor(branch: string, path: string, detail: string) {
    super(`${branch}${path === HOME_REPO_PATH ? '' : ` in Child Repo ${path}`} conflicts with its copy on ${REMOTE}; merge ${REMOTE}/${branch} into ${branch} by hand, then retry.\n${detail}`);
    this.name = 'EpicBranchDiverged';
  }
}

/** Kept in the repo, so it survives a restart and an `origin` branch someone else pushed is never touched. */
const publishedRef = (branch: string): string => `refs/harmonic/published/${branch}`;

const repoField = (path: string): { repo?: string } => (path === HOME_REPO_PATH ? {} : { repo: path });

async function mergeFromOrigin({ path, dir }: EpicRepoDir, branch: string): Promise<string | null> {
  if ((await Git.remoteBranchTip(dir, REMOTE, branch)) === null) return null;
  const tip = await Git.fetchRemoteBranch(dir, REMOTE, branch);
  if (await Git.isAncestor(dir, branch, tip)) return tip;
  const merged = await mergeIntoBase({ repoDir: dir, baseBranch: branch, branch: remoteTrackingRef(REMOTE, branch), expectedOid: tip, mode: 'merge', mutexHeld: true });
  if (merged.ok) return tip;
  if (merged.reason === 'conflict') throw new EpicBranchDiverged(branch, path, merged.detail);
  throw new Error(`could not bring ${branch} up to date with ${REMOTE}: ${merged.detail}`);
}

async function syncRepo(repo: EpicRepoDir, branch: string, scope: EpicSyncScope, record: RecordBranchStep): Promise<void> {
  const { path, dir } = repo;
  const marker = publishedRef(branch);
  const published = await Git.refExists(dir, marker);
  if (!published && scope === 'published-only') return;
  if (!(await Git.branchExists(dir, branch)) || (await Git.originUrl(dir)) === null) return;
  await withBaseCheckoutLock(dir, async () => {
    for (let attempt = 1; ; attempt++) {
      const originTip = await mergeFromOrigin(repo, branch);
      const tip = await Git.revParse(dir, `refs/heads/${branch}`);
      // Recorded first, so a crash after the push still leaves the origin branch to be synced and deleted.
      await Git.setRef(dir, marker, tip);
      if (originTip === tip) return;
      const pushed = await Git.pushToRemoteBranch(dir, REMOTE, tip, branch);
      if (pushed.ok) return;
      const moved = (await Git.remoteBranchTip(dir, REMOTE, branch)) !== originTip;
      if (!moved || attempt === MAX_PUSH_ATTEMPTS) throw new Error(`could not push ${branch}${path === HOME_REPO_PATH ? '' : ` in Child Repo ${path}`} to ${REMOTE}: ${pushed.detail}`);
    }
  });
  if (!published) await record({ step: 'branch-published', branch, remote: REMOTE, oid: await Git.revParse(dir, marker), ...repoField(path) });
}

/** Brings the local and `origin` copies of the Epic branch a Member is based on to the same commit, in every repo it spans. */
export async function syncMemberEpicBranches(
  task: { workingDir: string; baseBranch: string | null; repos?: readonly TaskRepo[] | null },
  scope: EpicSyncScope,
  record: RecordBranchStep,
): Promise<void> {
  const branch = task.baseBranch;
  if (branch === null || parseIntegrationBranch(branch) === null) return;
  const children = (task.repos ?? []).filter(({ path, baseBranch }) => path !== HOME_REPO_PATH && baseBranch === branch);
  await forEachYielding([{ path: HOME_REPO_PATH }, ...children], ({ path }) => syncRepo({ path, dir: join(task.workingDir, path) }, branch, scope, record));
}

/** Picks up what Kubernetes Members merged on `origin`; does nothing for an Epic that was never published. */
export async function syncPublishedEpic(homeDir: string, epicRef: TrackerRef, record: RecordBranchStep): Promise<void> {
  const repos: EpicRepoDir[] = [{ path: HOME_REPO_PATH, dir: homeDir }, ...(await epicChildRepos(homeDir, epicRef))];
  await forEachYielding(repos, (repo) => syncRepo(repo, integrationBranchName(epicRef), 'published-only', record));
}

/**
 * Deletes the `origin` copy of an Epic branch Harmonic published. Best effort: a refusal, or commits only `origin` has,
 * leaves that branch behind and never holds up retiring the local one.
 */
export async function unpublishEpicBranch({ path, dir }: EpicRepoDir, branch: string, record: RecordBranchStep): Promise<void> {
  const marker = publishedRef(branch);
  if (!(await Git.refExists(dir, marker))) return;
  try {
    const tip = await Git.remoteBranchTip(dir, REMOTE, branch);
    if (tip !== null) {
      if (!(await Git.isAncestor(dir, `refs/heads/${branch}`, tip))) throw new Error('it has commits that were never merged');
      await Git.deleteRemoteBranch(dir, REMOTE, branch, tip);
      await record({ step: 'branch-unpublished', branch, remote: REMOTE, ...repoField(path) });
    }
  } catch (error) {
    logger.error(`could not delete ${branch}${path === HOME_REPO_PATH ? '' : ` in Child Repo ${path}`} from ${REMOTE}: ${errorMessage(error)}`);
  }
  await Git.deleteRef(dir, marker);
}
