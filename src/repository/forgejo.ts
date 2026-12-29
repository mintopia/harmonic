import { forgejoClient, repoPath, verifyForgejoToken, type ForgejoConnection } from '../tracker/forgejo-client.js';
import { z } from 'zod';
import { parseWebUrl, type PullRequest, type PullRequestForge, type RepositoryAdapter } from './adapter.js';

const PAGE_SIZE = 50;

const createdSchema = z.object({ html_url: z.string().optional() });
const branchSchema = z.object({ ref: z.string(), repo_id: z.number().optional() });
const listedSchema = z.object({ html_url: z.string(), body: z.string().nullable(), head: branchSchema, base: branchSchema });

export interface ForgejoRepositoryConfig extends ForgejoConnection {
  /** `owner/name` on the instance. */
  repo: string;
}

/** The Forgejo Code Repository over its REST API with an access token. */
export function forgejoRepository({ repo, ...connection }: ForgejoRepositoryConfig): RepositoryAdapter {
  const client = forgejoClient(connection);
  const pulls = `/repos/${repoPath(repo)}/pulls`;

  const pullRequests: PullRequestForge = {
    async findOpen({ branch, baseBranch }) {
      const listed = await client.paginate(`${pulls}?state=open`, PAGE_SIZE, listedSchema);
      const found = listed.find(
        (pr) => pr.head.ref === branch && pr.base.ref === baseBranch && pr.head.repo_id !== undefined && pr.head.repo_id === pr.base.repo_id,
      );
      return found ? { url: found.html_url, body: found.body ?? '' } : null;
    },

    async open({ branch, baseBranch, title, body }) {
      const created = await client.request('POST', pulls, createdSchema, { head: branch, base: baseBranch, title, body });
      const url = created.html_url === undefined ? null : parseWebUrl(created.html_url);
      if (url === null) throw new Error('Forgejo returned no pull request URL');
      return { url, body };
    },

    async setBody(pullRequest: PullRequest, body: string) {
      const index = /\/pulls\/(\d+)\/?$/.exec(new URL(pullRequest.url).pathname)?.[1];
      if (index === undefined) throw new Error(`Not a Forgejo pull request URL: ${pullRequest.url}`);
      await client.request('PATCH', `${pulls}/${index}`, z.unknown(), { body });
    },
  };

  return {
    kind: 'forgejo',
    pullRequests,

    async verify() {
      const result = await verifyForgejoToken(client);
      return result.ok ? { ok: true } : result;
    },
  };
}
