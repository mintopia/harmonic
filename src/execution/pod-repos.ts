import { join } from 'node:path';
import { HOME_REPO_PATH, type TaskRepo } from '../db/schema.js';
import { parseRemote, type GitRemote } from '../repository/remote.js';
import { Git } from './git.js';
import { ChildRepoUnusable } from './task-worktree.js';

export interface PodRepo {
  path: string;
  codeRepository: string;
  baseBranch: string;
}

export interface PodRepos {
  home: PodRepo;
  childRepos: readonly PodRepo[];
}

const withoutCredentials = (url: string): string => {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return url;
  }
};

const WEB_PORTS: Record<string, number> = { http: 80, https: 443 };

const isLocalPath = (url: string): boolean => /^(?:[./]|file:)/i.test(url);

const remoteOf = (url: string): GitRemote | null => (isLocalPath(url) ? null : parseRemote(url));

const webPort = ({ scheme, port }: GitRemote): number | null => (scheme !== null && Object.hasOwn(WEB_PORTS, scheme) ? (port ?? WEB_PORTS[scheme]!) : null);

function onSameHost(a: GitRemote | null, b: GitRemote | null): boolean {
  if (a === null || b === null) return a === b;
  const [portA, portB] = [webPort(a), webPort(b)];
  return a.host === b.host && (portA === null || portB === null || portA === portB);
}

const hostLabel = (remote: GitRemote | null): string => (remote === null ? 'a local path' : `${remote.host}${remote.port === null ? '' : `:${remote.port}`}`);

/** A Repository Proxy holds one upstream credential, so a Child Repo has to share the Home Repo's host. */
export async function childPodRepos(task: { workingDir: string; repos?: readonly TaskRepo[] | null }, homeOrigin: string): Promise<PodRepo[]> {
  const home = remoteOf(homeOrigin);
  const children: PodRepo[] = [];
  for (const { path, baseBranch } of task.repos ?? []) {
    if (path === HOME_REPO_PATH) continue;
    if (baseBranch === null) throw new ChildRepoUnusable(path, 'it had no branch checked out when the Task started');
    const origin = await Git.originUrl(join(task.workingDir, path));
    if (origin === null) throw new ChildRepoUnusable(path, 'it has no origin remote, and a Kubernetes pod can only clone a repository from its remote. Add one, or switch the Child Repo off');
    const remote = remoteOf(origin);
    if (!onSameHost(home, remote)) {
      throw new ChildRepoUnusable(path, `its remote is on ${hostLabel(remote)}, but the Home Repo's is on ${hostLabel(home)}. A Kubernetes pod reaches one host only. Move the remote, or switch the Child Repo off`);
    }
    children.push({ path, codeRepository: withoutCredentials(origin), baseBranch });
  }
  return children;
}

export async function podRepos(task: { workingDir: string; repos?: readonly TaskRepo[] | null }, homeOrigin: string, homeBaseBranch: string): Promise<PodRepos> {
  return { home: { path: HOME_REPO_PATH, codeRepository: withoutCredentials(homeOrigin), baseBranch: homeBaseBranch }, childRepos: await childPodRepos(task, homeOrigin) };
}
