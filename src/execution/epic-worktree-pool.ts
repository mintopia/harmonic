import type { TrackerRef } from '../tracker/adapter.js';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bestEffort, reportFailure } from '../error-handling.js';
import { safeSegment } from '../archive/task-archive.js';
import { integrationBranchName } from './epic-coordinator.js';
import { Git } from './git.js';
import { WorktreeKeptError } from './unsaved-clones.js';

/**
 * Owns the deterministic `epic-<workspace>-<ref>` worktree checkouts of an
 * integration branch used by whole-Epic verification and post-merge checks.
 * One instance per workspace; the path is deterministic and solely owned by
 * the Epic, so a crash can leave either Git's worktree registration or its
 * directory behind — {@link acquire} reclaims either before retrying.
 */
export class EpicWorktreePool {
  private readonly paths = new Map<TrackerRef, string>();

  constructor(private readonly deps: { workspaceId: number; worktreesDir?: string | undefined }) {}

  get(epicRef: TrackerRef): string | undefined {
    return this.paths.get(epicRef);
  }

  async acquire(repoDir: string, epicRef: TrackerRef): Promise<string> {
    const existing = this.paths.get(epicRef);
    if (existing) return existing;
    const parent = this.deps.worktreesDir ?? tmpdir();
    mkdirSync(parent, { recursive: true });
    const path = join(parent, `epic-${this.deps.workspaceId}-${safeSegment(epicRef)}`);
    try {
      await Git.addWorktreeCheckout(repoDir, path, integrationBranchName(epicRef));
    } catch (err) {
      reportFailure(err, {
        op: 'epicWorktreePool.acquire.reclaim',
        level: 'debug',
        context: { workspaceId: this.deps.workspaceId, epicRef, path },
      });
      await this.reclaim(repoDir, path, integrationBranchName(epicRef));
    }
    this.paths.set(epicRef, path);
    return path;
  }

  private async reclaim(repoDir: string, path: string, branch: string): Promise<void> {
    try {
      await Git.removeWorktree(repoDir, path);
    } catch (error) {
      if (error instanceof WorktreeKeptError) {
        if (!(await Git.isValidWorktree(repoDir, path))) throw error;
        await Git.resetWorktree(repoDir, path, branch);
        return;
      }
      rmSync(path, { recursive: true, force: true });
    }
    await Git.addWorktreeCheckout(repoDir, path, branch);
  }

  async release(repoDir: string, epicRef: TrackerRef): Promise<void> {
    const worktreePath = this.paths.get(epicRef);
    if (!worktreePath) return;
    this.paths.delete(epicRef);
    await bestEffort(() => Git.removeWorktree(repoDir, worktreePath), {
      op: 'epicWorktreePool.release',
      level: 'debug',
      context: { workspaceId: this.deps.workspaceId, epicRef, worktreePath },
    });
  }
}
