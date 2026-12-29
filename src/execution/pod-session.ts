import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { HOME_REPO_PATH, type TaskExecution, type TaskRepo } from '../db/schema.js';
import type { ChildRepoCheckpoint, WorkflowStepOutputs } from '../domain/workflow-step-runs.js';
import { logger } from '../logger.js';
import { errorMessage } from '../error-handling.js';
import type { RepositoryPassService } from '../repository-proxy/pass-service.js';
import { repositoryPath } from '../repository-proxy/server.js';
import type { PodCredential } from './execution-targets.js';
import { POD_PASS_ENV, POD_PASS_KEY, POD_WORKSPACE, podLabels, type PodApi, type PodExecResult } from './kubernetes-pods.js';
import type { PodRepo } from './pod-repos.js';

const START_TIMEOUT_MS = 180_000;
const GIT_TIMEOUT_MS = 300_000;

export interface PodTarget {
  name: string;
  namespace: string;
  cpu: string;
  memory: string;
  repositoryProxyUrl: string;
}

export interface PodSessionSpec {
  taskId: number;
  target: PodTarget;
  image: string;
  source: TaskExecution['source'];
  /** The Home Repo first, then its Child Repos. */
  repos: readonly PodRepo[];
  branch: string;
  credentials?: PodCredential[];
}

export interface PodSessionDeps {
  api: PodApi;
  passes: Pick<RepositoryPassService, 'issue'>;
  onExecution: (execution: TaskExecution) => void | Promise<void>;
  workdir?: string;
  startTimeoutMs?: number;
  suffix?: () => string;
}

export type Checkpoint = NonNullable<WorkflowStepOutputs['checkpoint']>;

export interface RebasedRepo {
  path: string;
  baseSha: string;
}

export type ReposRebase =
  | { ok: true; rebased: RebasedRepo[] }
  | { ok: false; rebased: RebasedRepo[]; path: string; conflict: boolean; detail: string; baseSha: string | null; conflictedFiles: string[] };

export interface PodRepoState extends TaskRepo {
  headOid: string;
  dirty: boolean;
}

interface RepoPush {
  sha: string | null;
  forced: boolean;
  unchanged: boolean;
  files?: number;
  error?: string;
}

interface RepoInPod extends PodRepo {
  dir: string;
  passEnv: string;
  secretKey: string;
  pass: string | null;
  remoteTip: string | null;
}

const isHome = ({ path }: { path: string }): boolean => path === HOME_REPO_PATH;

const lastLine = (text: string): string => text.trim().split('\n').at(-1) ?? '';

export const podName = (taskId: number, suffix: string): string => `harmonic-task-${taskId}-${suffix}`;

export class PodSession {
  private readonly api: PodApi;
  private readonly workdir: string;
  private readonly name: string;
  private readonly secretName: string;
  private readonly repos: RepoInPod[];
  private disposed = false;
  private created = false;
  private secretCreated = false;
  private queue: Promise<unknown> = Promise.resolve();
  private execution: TaskExecution;

  constructor(
    private readonly spec: PodSessionSpec,
    private readonly deps: PodSessionDeps,
  ) {
    this.api = deps.api;
    this.workdir = deps.workdir ?? `${POD_WORKSPACE}/repo`;
    this.repos = spec.repos.map((repo, index) => {
      const childPass = `${POD_PASS_ENV}_${index}`;
      return { ...repo, dir: join(this.workdir, repo.path), passEnv: isHome(repo) ? POD_PASS_ENV : childPass, secretKey: isHome(repo) ? POD_PASS_KEY : childPass, pass: null, remoteTip: null };
    });
    this.name = podName(spec.taskId, deps.suffix?.() ?? randomBytes(2).toString('hex'));
    this.secretName = this.name;
    this.execution = { target: spec.target.name, podName: null, podState: 'pending', namespace: spec.target.namespace, image: spec.image, source: spec.source };
  }

  get podName(): string {
    return this.name;
  }

  get repoDir(): string {
    return this.workdir;
  }

  get credentialValues(): string[] {
    const values = [...this.repos.map(({ pass }) => pass), ...(this.spec.credentials ?? []).map((c) => c.value)];
    return values.filter((value): value is string => value !== null && value !== '');
  }

  hasCredential(envName: string): boolean {
    return (this.spec.credentials ?? []).some((c) => c.envName === envName);
  }

  spawnHarness(command: string, args: readonly string[], env: Record<string, string> = {}): Promise<ChildProcess> {
    return this.api.execStream(this.spec.target.namespace, this.name, [command, ...args], { env, cwd: this.workdir });
  }

  streamFile(file: string, follow: boolean): Promise<ChildProcess> {
    const argv = follow ? ['tail', '-F', '-c', '+1', file] : ['cat', file];
    return this.api.execStream(this.spec.target.namespace, this.name, argv, { cwd: this.workdir });
  }

  private async record(patch: Partial<TaskExecution>): Promise<void> {
    this.execution = { ...this.execution, ...patch };
    try {
      await this.deps.onExecution(this.execution);
    } catch (error) {
      logger.warn(`task ${this.spec.taskId}: recording the pod state failed: ${errorMessage(error)}`);
    }
  }

  async start(): Promise<void> {
    const { target, taskId, image, branch } = this.spec;
    try {
      const credentials = this.spec.credentials ?? [];
      const data: Record<string, string> = Object.fromEntries(credentials.map((c) => [c.envName, c.value]));
      for (const repo of this.repos) {
        repo.pass = await this.deps.passes.issue(target.name, { codeRepository: repo.codeRepository, baseBranch: repo.baseBranch, ticketBranch: branch });
        data[repo.secretKey] = repo.pass;
      }
      await this.api.createSecret(target.namespace, this.secretName, data, podLabels(taskId));
      this.secretCreated = true;
      await this.api.createPod({ name: this.name, namespace: target.namespace, secretName: this.secretName, credentialKeys: [...credentials.map((c) => c.envName), ...this.repos.filter((repo) => !isHome(repo)).map((repo) => repo.passEnv)], image, cpu: target.cpu, memory: target.memory, taskId });
      this.created = true;
      await this.record({ podName: this.name, podState: 'pending' });
      await this.api.waitForRunning(target.namespace, this.name, this.deps.startTimeoutMs ?? START_TIMEOUT_MS);
      await this.record({ podState: 'running' });
      for (const repo of this.repos) await this.clone(repo);
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  private async clone(repo: RepoInPod): Promise<void> {
    const named = isHome(repo) ? '' : `Child Repo ${repo.path} `;
    if (!isHome(repo)) {
      const ignored = await this.inRepo(this.home, 'git check-ignore -q "$HARMONIC_CHILD/"', { HARMONIC_CHILD: repo.path });
      if (ignored.code === 1) throw new Error(`the Task's branch does not gitignore Child Repo ${repo.path}. Push the ignore rule to the Home Repo's base branch, then retry`);
      if (ignored.code !== 0) throw new Error(`reading the ignore rule for Child Repo ${repo.path} failed: ${this.failureText(ignored)}`);
    }
    const cloned = await this.shell(
      repo,
      `mkdir -p "$HARMONIC_WORKDIR" && cd "$HARMONIC_WORKDIR"
git init -q
git remote add origin "$HARMONIC_REMOTE"
tip=$(gitWithPass ls-remote origin "refs/heads/$HARMONIC_BRANCH")
gitWithPass fetch -q origin "+refs/heads/$HARMONIC_BASE:refs/remotes/origin/$HARMONIC_BASE"
if [ -n "$tip" ]; then
  gitWithPass fetch -q origin "+refs/heads/$HARMONIC_BRANCH:refs/remotes/origin/$HARMONIC_BRANCH"
  git checkout -q -B "$HARMONIC_BRANCH" "refs/remotes/origin/$HARMONIC_BRANCH"
else
  git checkout -q -B "$HARMONIC_BRANCH" "refs/remotes/origin/$HARMONIC_BASE"
fi
echo "\${tip%%[[:space:]]*}"`,
    );
    if (cloned.code !== 0) throw new Error(`cloning ${named}through the Repository Proxy failed: ${this.failureText(cloned)}`);
    repo.remoteTip = lastLine(cloned.stdout) || null;
  }

  private get home(): RepoInPod {
    return this.repos[0]!;
  }

  private scrub(text: string): string {
    return this.credentialValues.reduce((out, secret) => out.split(secret).join('***'), text);
  }

  private failureText(result: PodExecResult): string {
    return this.scrub((result.stderr || result.stdout).trim());
  }

  private shell(repo: RepoInPod, script: string, env: Record<string, string> = {}): Promise<PodExecResult> {
    const gitWithPass = `gitWithPass() { git -c "http.extraHeader=Authorization: Bearer \${${repo.passEnv}}" "$@"; }`;
    const repoEnv = {
      HARMONIC_REMOTE: `${this.spec.target.repositoryProxyUrl.replace(/\/+$/, '')}${repositoryPath(repo.codeRepository)}`,
      HARMONIC_BASE: repo.baseBranch,
      HARMONIC_BRANCH: this.spec.branch,
      HARMONIC_WORKDIR: repo.dir,
    };
    return this.api.exec(this.spec.target.namespace, this.name, ['sh', '-c', `${gitWithPass}\nset -eu\n${script}`], { env: { ...repoEnv, ...env }, timeoutMs: GIT_TIMEOUT_MS });
  }

  /** Without its own `.git`, git in a Child Repo's directory would silently answer for the Home Repo. */
  private inRepo(repo: RepoInPod, script: string, env: Record<string, string> = {}): Promise<PodExecResult> {
    const ownRepo = isHome(repo) ? '' : '[ -e .git ] || { echo "it is no longer a git repository" >&2; exit 1; }\n';
    return this.shell(repo, `cd "$HARMONIC_WORKDIR"\n${ownRepo}${script}`, env);
  }

  async run(script: string, env: Record<string, string>, timeoutMs: number, cwd = this.workdir): Promise<PodExecResult> {
    const result = await this.api.exec(this.spec.target.namespace, this.name, ['sh', '-c', script], { env, timeoutMs, cwd });
    return { ...result, stdout: this.scrub(result.stdout), stderr: this.scrub(result.stderr) };
  }

  /** `baseOid` is where the Ticket branch left the remote base, so it moves with a rebase. */
  async repoStates(): Promise<PodRepoState[]> {
    const states: PodRepoState[] = [];
    for (const repo of this.repos) {
      const result = await this.inRepo(
        repo,
        `head=$(git rev-parse HEAD)
base=$(git merge-base "refs/remotes/origin/$HARMONIC_BASE" HEAD) || base=
dirty=$(git status --porcelain)
echo "$head $base \${dirty:+dirty}"`,
      );
      if (result.code !== 0) throw new Error(`reading the pod's changes${isHome(repo) ? '' : ` in Child Repo ${repo.path}`} failed: ${this.failureText(result)}`);
      const [headOid = '', baseOid = '', dirty = ''] = lastLine(result.stdout).split(' ');
      states.push({ path: repo.path, baseBranch: repo.baseBranch, baseOid: baseOid || null, headOid, dirty: dirty !== '' });
    }
    return states;
  }

  private serialised<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  rebase(): Promise<ReposRebase> {
    return this.serialised(async () => {
      const rebased: RebasedRepo[] = [];
      for (const repo of this.repos) {
        const { path } = repo;
        const fetched = await this.inRepo(repo, 'gitWithPass fetch -q origin "+refs/heads/$HARMONIC_BASE:refs/remotes/origin/$HARMONIC_BASE"\ngit rev-parse "refs/remotes/origin/$HARMONIC_BASE"');
        if (fetched.code !== 0) return { ok: false, rebased, path, conflict: false, detail: this.failureText(fetched), baseSha: null, conflictedFiles: [] };
        const baseSha = lastLine(fetched.stdout);
        const result = await this.inRepo(repo, `git -c user.name=Harmonic -c user.email=harmonic@localhost rebase --autostash ${baseSha}`);
        if (result.code !== 0) {
          const detail = this.failureText(result);
          const unmerged = await this.inRepo(repo, 'git diff --name-only --diff-filter=U');
          const conflictedFiles = unmerged.stdout.split('\n').filter((line) => line !== '');
          await this.inRepo(repo, 'git rebase --abort || true');
          return { ok: false, rebased, path, conflict: conflictedFiles.length > 0, detail, baseSha, conflictedFiles };
        }
        rebased.push({ path, baseSha });
      }
      return { ok: true, rebased };
    });
  }

  sync(): Promise<string | null> {
    return this.serialised(async () => {
      for (const repo of this.repos) {
        const synced = await this.inRepo(
          repo,
          `${isHome(repo) ? '' : 'if [ -z "$(gitWithPass ls-remote origin "refs/heads/$HARMONIC_BRANCH")" ]; then exit 0; fi\n'}gitWithPass fetch -q origin "+refs/heads/$HARMONIC_BRANCH:refs/remotes/origin/$HARMONIC_BRANCH"
git reset -q --hard "refs/remotes/origin/$HARMONIC_BRANCH"
git rev-parse HEAD`,
        );
        if (synced.code !== 0) return `${isHome(repo) ? '' : `Child Repo ${repo.path}: `}${this.failureText(synced) || (synced.timedOut ? 'timed out' : 'the sync failed')}`;
        repo.remoteTip = lastLine(synced.stdout) || null;
      }
      return null;
    });
  }

  /** One repo's failed push never stops the others, so as much work as possible is saved. */
  checkpoint(): Promise<Checkpoint> {
    return this.serialised(async () => {
      const [home, ...children] = this.repos;
      const homePush = await this.push(home!);
      const childRepos: ChildRepoCheckpoint[] = [];
      for (const child of children) {
        const { unchanged, ...pushed } = await this.push(child);
        if (!unchanged) childRepos.push({ path: child.path, ...pushed });
      }
      return { branch: this.spec.branch, ...homePush, ...(childRepos.length > 0 ? { childRepos } : {}) };
    });
  }

  private async push(repo: RepoInPod): Promise<RepoPush> {
    const failed = (error: string): RepoPush => ({ sha: null, forced: false, unchanged: false, error });
    let pushed: PodExecResult;
    try {
      pushed = await this.inRepo(
        repo,
        `sha=$(git rev-parse HEAD)
forced=0
${isHome(repo) ? '' : 'if [ "$sha" = "$HARMONIC_TIP" ] || { [ -z "$HARMONIC_TIP" ] && git merge-base --is-ancestor HEAD "refs/remotes/origin/$HARMONIC_BASE"; }; then exit 0; fi\n'}if [ -n "$HARMONIC_TIP" ] && ! git merge-base --is-ancestor "$HARMONIC_TIP" HEAD 2>/dev/null; then forced=1; fi
previous="\${HARMONIC_TIP:-refs/remotes/origin/$HARMONIC_BASE}"
files=$(git diff --name-only "$previous..HEAD" 2>/dev/null | wc -l | tr -d '[:space:]') || files=
gitWithPass push -q --force origin "HEAD:refs/heads/$HARMONIC_BRANCH"
echo "$sha $forced $files"`,
        { HARMONIC_TIP: repo.remoteTip ?? '' },
      );
    } catch (error) {
      return failed(this.scrub(errorMessage(error)));
    }
    if (pushed.code !== 0) return failed(this.failureText(pushed) || (pushed.timedOut ? 'timed out' : 'the push failed'));
    const [sha = '', forced, filesText = ''] = lastLine(pushed.stdout).split(' ');
    if (sha === '') return { sha: repo.remoteTip, forced: false, unchanged: true };
    const unchanged = sha === repo.remoteTip;
    repo.remoteTip = sha;
    const files = Number(filesText);
    return { sha, forced: forced === '1', unchanged, ...(!unchanged && filesText !== '' && Number.isInteger(files) ? { files } : {}) };
  }

  async isLost(): Promise<boolean> {
    if (this.disposed || !this.created) return false;
    try {
      return await this.api.podGone(this.spec.target.namespace, this.name);
    } catch {
      return false;
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const { namespace } = this.spec.target;
    const failures: string[] = [];
    if (this.created) await this.api.deletePod(namespace, this.name).catch((error: unknown) => failures.push(`pod: ${errorMessage(error)}`));
    if (this.secretCreated) await this.api.deleteSecret(namespace, this.secretName).catch((error: unknown) => failures.push(`secret: ${errorMessage(error)}`));
    if (failures.length > 0) logger.warn(`task ${this.spec.taskId}: deleting ${this.name} failed (${failures.join('; ')})`);
    if (this.created || this.secretCreated) await this.record({ podState: failures.length > 0 ? 'lost' : 'deleted' });
  }
}
