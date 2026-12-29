import { lstatSync, readFileSync, statSync, watch, type FSWatcher, type WatchEventType } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { WorkspaceRow } from '../db/schema.js';
import { logger } from '../logger.js';
import { InFlight } from '../reliability/in-flight.js';
import { forEachYielding } from '../reliability/yield.js';
import { detectChildRepos, type DetectedChildRepo } from '../repository/child-repos.js';
import { readWorkspaceGitStatus, type WorkspaceGitStatus } from '../repository/workspace-git.js';

export interface WorkspaceWatcherEvents {
  fsChanged(workspaceId: number): void;
  gitStatus(workspaceId: number, status: WorkspaceGitStatus): void;
}

type WatchedWorkspace = {
  watchers: Map<string, FSWatcher>;
  signature: string;
  timer: ReturnType<typeof setTimeout> | null;
  fsChanged: boolean;
  gitChanged: boolean;
  childRepos: DetectedChildRepo[];
  childReposStale: boolean;
  refreshing: boolean;
  refreshQueued: boolean;
  degraded: boolean;
  stopped: boolean;
};

function isWatchExhausted(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOSPC' || code === 'EMFILE';
}

function signatureOf(workspace: WorkspaceRow): string {
  return JSON.stringify([resolve(workspace.workingDir), [...workspace.excludedDirectories].sort()]);
}

function newState(signature: string): WatchedWorkspace {
  return { watchers: new Map(), signature, timer: null, fsChanged: false, gitChanged: false, childRepos: [], childReposStale: true, refreshing: false, refreshQueued: false, degraded: false, stopped: false };
}

function gitMetadataPaths(root: string): string[] {
  const dotGit = resolve(root, '.git');
  try {
    if (!statSync(dotGit).isFile()) return [resolve(dotGit, 'index'), resolve(dotGit, 'HEAD')];
    const target = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)\s*$/m)?.[1];
    if (target) return [resolve(root, target, 'index'), resolve(root, target, 'HEAD')];
  } catch {
  }
  return [resolve(dotGit, 'index'), resolve(dotGit, 'HEAD')];
}

export const WATCHER_GRACE_MS = 30_000;

/** Watches the user-visible portion of a Workspace only while it has subscribers, and sends one update per change burst. */
export class WorkspaceWatcher {
  private readonly watched = new Map<number, WatchedWorkspace>();
  private readonly subscribers = new Map<number, number>();
  private readonly graceTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly chains = new Map<number, Promise<void>>();
  private readonly walks = new InFlight();

  constructor(
    private readonly debounceMs: () => number,
    private readonly events: WorkspaceWatcherEvents,
    private readonly lookup: (workspaceId: number) => Promise<WorkspaceRow | undefined> = async () => undefined,
    private readonly graceMs: number = WATCHER_GRACE_MS,
  ) {}

  /** Register interest in a Workspace; the first subscriber starts its watcher. Returns an idempotent release. */
  subscribe(workspaceId: number): () => void {
    this.subscribers.set(workspaceId, (this.subscribers.get(workspaceId) ?? 0) + 1);
    this.cancelGrace(workspaceId);
    this.enqueue(workspaceId, () => this.ensureStarted(workspaceId));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.subscribers.get(workspaceId) ?? 1) - 1;
      if (remaining > 0) {
        this.subscribers.set(workspaceId, remaining);
        return;
      }
      this.subscribers.delete(workspaceId);
      this.scheduleGrace(workspaceId);
    };
  }

  /** Resolves once queued start/stop work has finished. */
  async settled(): Promise<void> {
    await Promise.all([...this.chains.values()]);
  }

  /** Applies Workspace changes to watchers that are running; never starts one. */
  async sync(workspaces: readonly WorkspaceRow[]): Promise<void> {
    const wanted = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
    await Promise.all([...this.watched.keys()].map((id) => this.enqueue(id, async () => {
      const workspace = wanted.get(id);
      if (!workspace) {
        this.subscribers.delete(id);
        this.cancelGrace(id);
        await this.stop(id);
        return;
      }
      const state = this.watched.get(id);
      if (!state || state.signature === signatureOf(workspace)) return;
      await this.stop(id);
      if (this.subscribers.has(id) || this.graceTimers.has(id)) await this.start(workspace, signatureOf(workspace));
    })));
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.graceTimers.keys()]) this.cancelGrace(id);
    this.subscribers.clear();
    await this.settled();
    await this.walks.drain();
    await Promise.all([...this.watched.keys()].map((id) => this.stop(id)));
  }

  /** Number of active directory watches for a Workspace (0 when unwatched). */
  watchCount(workspaceId: number): number {
    return this.watched.get(workspaceId)?.watchers.size ?? 0;
  }

  isDegraded(workspaceId: number): boolean {
    return this.watched.get(workspaceId)?.degraded ?? false;
  }

  private enqueue(workspaceId: number, task: () => Promise<void>): Promise<void> {
    const next: Promise<void> = (this.chains.get(workspaceId) ?? Promise.resolve())
      .then(task)
      .catch((err) => {
        logger.warn('workspace watcher task failed', { workspaceId, error: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        if (this.chains.get(workspaceId) === next) this.chains.delete(workspaceId);
      });
    this.chains.set(workspaceId, next);
    return next;
  }

  private async ensureStarted(workspaceId: number): Promise<void> {
    if (this.watched.has(workspaceId) || !this.subscribers.has(workspaceId)) return;
    const workspace = await this.lookup(workspaceId);
    if (!workspace || !this.subscribers.has(workspaceId) || this.watched.has(workspaceId)) return;
    await this.start(workspace, signatureOf(workspace));
  }

  private scheduleGrace(workspaceId: number): void {
    this.cancelGrace(workspaceId);
    const timer = setTimeout(() => {
      this.graceTimers.delete(workspaceId);
      this.enqueue(workspaceId, async () => {
        if (!this.subscribers.has(workspaceId)) await this.stop(workspaceId);
      });
    }, this.graceMs);
    timer.unref();
    this.graceTimers.set(workspaceId, timer);
  }

  private cancelGrace(workspaceId: number): void {
    const timer = this.graceTimers.get(workspaceId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.graceTimers.delete(workspaceId);
  }

  private async start(workspace: WorkspaceRow, signature: string): Promise<void> {
    const root = resolve(workspace.workingDir);
    const state = newState(signature);
    this.watched.set(workspace.id, state);
    if (dirname(root) === root) {
      logger.warn('workspace watcher skipped: refusing to watch a filesystem root', { workspaceId: workspace.id, root });
      return;
    }
    const excluded = new Set(workspace.excludedDirectories.map((path) => resolve(root, path)));
    const isIgnored = (path: string): boolean => {
      const resolved = resolve(path);
      return [...excluded].some((directory) => resolved === directory || resolved.startsWith(`${directory}${sep}`));
    };
    const isNestedGitDir = (dir: string): boolean => relative(root, dir).split(sep).indexOf('.git') > 0;
    const gitPaths = gitMetadataPaths(root);
    const gitDirs = new Set(gitPaths.map((path) => dirname(path)));
    const childGitDirs = new Set<string>();
    const isGitPath = (path: string): boolean => {
      const resolved = resolve(path);
      if (childGitDirs.has(dirname(resolved))) return ['index', 'HEAD'].includes(basename(resolved));
      return gitPaths.includes(resolved) || ['.git/index', '.git/HEAD'].includes(relative(root, resolved).split(sep).join('/'));
    };

    const unwatch = (dir: string): void => {
      for (const [watched, watcher] of [...state.watchers]) {
        if (watched !== dir && !watched.startsWith(`${dir}${sep}`)) continue;
        watcher.close();
        state.watchers.delete(watched);
      }
    };

    const addWatch = (dir: string): boolean => {
      if (state.stopped || state.degraded) return false;
      if (state.watchers.has(dir)) return true;
      try {
        const watcher = watch(dir, { persistent: true, recursive: false }, (event, filename) => onEvent(event, dir, filename === null ? null : String(filename)));
        watcher.on('error', (err) => {
          if (state.watchers.get(dir) === watcher) state.watchers.delete(dir);
          watcher.close();
          if (isWatchExhausted(err)) markDegraded(err);
          else logger.warn('workspace watcher error', { workspaceId: workspace.id, root, dir, error: err instanceof Error ? err.message : String(err) });
        });
        state.watchers.set(dir, watcher);
        return true;
      } catch (err) {
        if (isWatchExhausted(err)) markDegraded(err);
        else if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && (err as NodeJS.ErrnoException).code !== 'ENOTDIR') {
          logger.warn('workspace watcher error', { workspaceId: workspace.id, root, dir, error: err instanceof Error ? err.message : String(err) });
        }
        return false;
      }
    };

    const markDegraded = (err: unknown): void => {
      if (state.degraded) return;
      state.degraded = true;
      logger.warn('workspace watcher degraded: out of file watches, new directories will not be watched', {
        workspaceId: workspace.id,
        root,
        watches: state.watchers.size,
        error: err instanceof Error ? err.message : String(err),
      });
    };

    const walk = async (start: string): Promise<void> => {
      const pending = [start];
      await forEachYielding(pending, async (dir) => {
        if (state.stopped || state.degraded || isIgnored(dir) || isNestedGitDir(dir) || !addWatch(dir)) return;
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          unwatch(dir);
          return;
        }
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.isSymbolicLink()) pending.push(join(dir, entry.name));
        }
      });
    };

    const currentChildRepos = async (): Promise<DetectedChildRepo[]> => {
      if (!state.childReposStale) return state.childRepos;
      state.childReposStale = false;
      try {
        state.childRepos = await detectChildRepos(root);
      } catch (err) {
        state.childReposStale = true;
        throw err;
      }
      const found = new Set(state.childRepos.map((repo) => join(root, repo.path, '.git')));
      for (const dir of childGitDirs) {
        if (found.has(dir)) continue;
        childGitDirs.delete(dir);
        unwatch(dir);
      }
      for (const dir of found) {
        childGitDirs.add(dir);
        addWatch(dir);
      }
      return state.childRepos;
    };

    const refreshStatus = async (): Promise<void> => {
      state.refreshQueued = true;
      if (state.refreshing) return;
      state.refreshing = true;
      while (state.refreshQueued && !state.stopped) {
        state.refreshQueued = false;
        try {
          const status = await readWorkspaceGitStatus(root, await currentChildRepos());
          if (!state.stopped) this.events.gitStatus(workspace.id, status);
        } catch (err) {
          logger.warn('workspace git status refresh failed', { workspaceId: workspace.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
      state.refreshing = false;
    };

    const adoptNewChildren = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const child = join(dir, entry.name);
        if (entry.isDirectory() && !entry.isSymbolicLink() && !state.watchers.has(child)) await walk(child);
      }
    };

    const recordChange = (event: WatchEventType, dir: string, filename: string | null, path: string): boolean => {
      const gitChanged = isGitPath(path) || (filename === null && childGitDirs.has(dir));
      if (gitChanged) state.gitChanged = true;
      else if (!isIgnored(path) && !isNestedGitDir(dir)) state.fsChanged = true;
      else return false;
      // Finding Child Repos walks the whole tree, so a plain content write reuses the last result.
      if (gitChanged || event === 'rename' || filename === null || filename === '.gitignore') state.childReposStale = true;
      return true;
    };

    const onEvent = (event: WatchEventType, dir: string, filename: string | null): void => {
      if (state.stopped) return;
      // The watched directory itself was removed or renamed: release it and its descendants.
      // macOS may report this only as a null-filename event on the directory's own watcher,
      // with the parent's child event coalesced away, so this is the sole reliable prune signal.
      try {
        if (!lstatSync(dir).isDirectory()) throw new Error('not a directory');
      } catch {
        state.fsChanged = true;
        state.childReposStale = true;
        this.schedule(workspace.id, state, refreshStatus);
        unwatch(dir);
        return;
      }
      const path = filename === null ? dir : join(dir, filename);
      if (!isGitPath(path) && relative(root, path).startsWith('..')) return;
      if (!recordChange(event, dir, filename, path)) return;
      this.schedule(workspace.id, state, refreshStatus);
      // Without a filename the new entry is unknown, so look for subdirectories not yet watched.
      if (filename === null && !gitDirs.has(dir) && !childGitDirs.has(dir)) this.walks.add(adoptNewChildren(dir), 'workspace watcher rescan');
      if (filename === null || isGitPath(path) || isIgnored(path)) return;
      let isDirectory = false;
      try {
        isDirectory = lstatSync(path).isDirectory();
      } catch {
        unwatch(path);
        return;
      }
      if (isDirectory && !state.watchers.has(path)) {
        this.walks.add(walk(path), 'workspace watcher walk');
      }
    };

    for (const gitDir of gitDirs) addWatch(gitDir);
    await currentChildRepos().catch((err: unknown) => logger.warn('workspace watcher could not find Child Repos', { workspaceId: workspace.id, root, error: err instanceof Error ? err.message : String(err) }));
    await walk(root);
  }

  private schedule(workspaceId: number, state: WatchedWorkspace, refreshStatus: () => Promise<void>): void {
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = null;
      const fsChanged = state.fsChanged;
      const gitChanged = state.gitChanged || fsChanged;
      state.fsChanged = false;
      state.gitChanged = false;
      if (fsChanged) this.events.fsChanged(workspaceId);
      if (gitChanged) this.walks.add(refreshStatus(), 'workspace git status refresh');
    }, this.debounceMs());
  }

  private async stop(id: number): Promise<void> {
    const state = this.watched.get(id);
    if (!state) return;
    this.watched.delete(id);
    if (state.timer !== null) clearTimeout(state.timer);
    state.stopped = true;
    for (const watcher of state.watchers.values()) watcher.close();
    state.watchers.clear();
  }
}
