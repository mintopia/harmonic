export interface PullRequestBranches {
  branch: string;
  baseBranch: string;
}

export interface OpenPRInput extends PullRequestBranches {
  title: string;
  body: string;
}

export interface PullRequest {
  url: string;
  body: string;
}

/** The PRs/MRs of one repository. Every branch it is given is already pushed. */
export interface PullRequestForge {
  /** The open PR/MR from `branch` onto `baseBranch` in the same repository, never one from a fork; null when there is none. */
  findOpen(branches: PullRequestBranches): Promise<PullRequest | null>;
  /** Opens a PR/MR; throws when the forge refuses or reports no URL. */
  open(input: OpenPRInput): Promise<PullRequest>;
  setBody(pullRequest: PullRequest, body: string): Promise<void>;
}

export type RepositoryVerifyResult = { ok: true } | { ok: false; reason: string };

/** The Code Repository seam: where branches and PRs live, independent of where tickets live. */
export interface RepositoryAdapter {
  readonly kind: string;
  /** Null when this kind has no hosting API to open one on. */
  readonly pullRequests: PullRequestForge | null;
  /** Checks the repository is reachable with the ambient credentials. */
  verify(): Promise<RepositoryVerifyResult>;
}

/** The http(s) URL a hosting CLI printed for the PR/MR it created (its last such line), or null when none is present. */
export function pullRequestUrlFromOutput(stdout: string): string | null {
  for (const line of stdout.split('\n').reverse()) {
    const candidate = line.trim();
    if (candidate === '' || /\s/.test(candidate)) continue;
    const url = parseWebUrl(candidate);
    if (url !== null) return url;
  }
  return null;
}

/** The input as a normalised http(s) URL, or null when it is not one. */
export function parseWebUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}
