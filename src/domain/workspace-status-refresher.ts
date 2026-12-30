import { errorMessage } from '../error-handling.js';
import { logger } from '../logger.js';
import { detectChildRepos, type DetectedChildRepo } from '../repository/child-repos.js';
import { readWorkspaceGitStatus, type WorkspaceGitStatus } from '../repository/workspace-git.js';

export interface WorkspaceStatusEvents {
  childReposDetected(childRepos: readonly DetectedChildRepo[]): void;
  gitStatus(status: WorkspaceGitStatus): void;
}

export class WorkspaceStatusRefresher {
  private childRepos: readonly DetectedChildRepo[] | undefined;
  private childReposStale = true;
  private refreshQueued = false;
  private currentRun: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly workspaceId: number,
    private readonly root: string,
    private readonly events: WorkspaceStatusEvents,
  ) {}

  markChildReposStale(): void {
    this.childReposStale = true;
  }

  stop(): void {
    this.stopped = true;
  }

  refresh(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.refreshQueued = true;
    this.currentRun ??= this.runUntilSettled();
    return this.currentRun;
  }

  private async runUntilSettled(): Promise<void> {
    while (this.refreshQueued && !this.stopped) {
      this.refreshQueued = false;
      try {
        const status = await readWorkspaceGitStatus(this.root, await this.lastDetectedChildRepos());
        if (!this.stopped) this.events.gitStatus(status);
      } catch (err) {
        logger.warn('workspace git status refresh failed', { workspaceId: this.workspaceId, error: errorMessage(err) });
      }
    }
    this.currentRun = null;
  }

  private async lastDetectedChildRepos(): Promise<readonly DetectedChildRepo[] | undefined> {
    if (this.childRepos && !this.childReposStale) return this.childRepos;
    this.childReposStale = false;
    try {
      this.childRepos = await detectChildRepos(this.root);
    } catch (err) {
      this.childReposStale = true;
      logger.warn('Child Repo detection failed', { workspaceId: this.workspaceId, root: this.root, error: errorMessage(err) });
      return this.childRepos;
    }
    if (!this.stopped) this.events.childReposDetected(this.childRepos);
    return this.childRepos;
  }
}
