import { HOME_REPO_PATH, type RepoPullRequest } from '../db/schema.js';
import { errorMessage } from '../error-handling.js';
import type { PullRequest, RepositoryAdapter } from '../repository/adapter.js';
import { Git } from './git.js';

export interface PullRequestRepo {
  path: string;
  baseBranch: string;
  /** The remote already holds the Task branch, and may be ahead of this checkout. */
  pushed: boolean;
}

export interface PullRequestFailure {
  repo: string;
  detail: string;
}

export interface PullRequestsResult {
  opened: RepoPullRequest[];
  failures: PullRequestFailure[];
}

export const NO_FORGE = 'no pull request was opened: the repository has no forge to open one on';

export interface OpenPullRequestsInput {
  repos: readonly PullRequestRepo[];
  branch: string;
  title: string;
  ticketLine: string;
  dirOf: (repo: string) => string;
  adapterFor: (repo: string) => Promise<RepositoryAdapter | null>;
}

interface OpenedPullRequest extends RepoPullRequest {
  pullRequest: PullRequest;
  setBody: (body: string) => Promise<void>;
}

const BLOCK_START = '<!-- harmonic:links -->';
const BLOCK_END = '<!-- /harmonic:links -->';

function linksBlock(ticketLine: string, siblings: readonly RepoPullRequest[]): string {
  const related = siblings.map(({ repo, url }) => `- ${repo === HOME_REPO_PATH ? 'Home Repo' : `\`${repo}\``}: ${url}`);
  return [BLOCK_START, ticketLine, ...(related.length > 0 ? ['', 'Related pull requests:', '', ...related] : []), BLOCK_END].join('\n');
}

function withLinksBlock(body: string, block: string): string {
  const text = body.replaceAll('\r\n', '\n');
  const start = text.indexOf(BLOCK_START);
  const end = text.indexOf(BLOCK_END, start);
  if (start !== -1 && end !== -1) return text.slice(0, start) + block + text.slice(end + BLOCK_END.length);
  return text.trim() === '' ? block : `${text.trimEnd()}\n\n${block}`;
}

async function openOne(input: OpenPullRequestsInput, repo: PullRequestRepo): Promise<OpenedPullRequest> {
  const { branch, title, ticketLine } = input;
  const { path, baseBranch } = repo;
  const adapter = await input.adapterFor(path);
  if (!adapter) throw new Error(NO_FORGE);
  if (!repo.pushed) await Git.pushTaskBranch(input.dirOf(path), 'origin', branch);
  const forge = adapter.pullRequests;
  if (!forge) throw new Error(NO_FORGE);
  const pullRequest = (await forge.findOpen({ branch, baseBranch })) ?? (await forge.open({ branch, baseBranch, title, body: linksBlock(ticketLine, []) }));
  return { repo: path, url: pullRequest.url, pullRequest, setBody: (body) => forge.setBody(pullRequest, body) };
}

/** Reuses or opens one PR per repo, then links them to each other. One repo's failure never stops the others, so a rerun only has the rest to do. */
export async function openPullRequests(input: OpenPullRequestsInput): Promise<PullRequestsResult> {
  const opened: OpenedPullRequest[] = [];
  const failures: PullRequestFailure[] = [];
  for (const repo of input.repos) {
    try {
      opened.push(await openOne(input, repo));
    } catch (error) {
      failures.push({ repo: repo.path, detail: errorMessage(error) });
    }
  }
  for (const { repo, url, pullRequest, setBody } of opened) {
    const body = withLinksBlock(pullRequest.body, linksBlock(input.ticketLine, opened.filter((other) => other.repo !== repo)));
    if (body === pullRequest.body.replaceAll('\r\n', '\n')) continue;
    try {
      await setBody(body);
    } catch (error) {
      failures.push({ repo, detail: `opened ${url} but could not update its links: ${errorMessage(error)}` });
    }
  }
  return { opened: opened.map(({ repo, url }) => ({ repo, url })), failures };
}
