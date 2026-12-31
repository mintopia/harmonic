import { describe, it, expect } from 'vitest';
import { forgejoRepository } from '../src/repository/forgejo.js';
import { parseForgejoRemote } from '../src/tracker/forgejo-client.js';
import type { TrackerHttp } from '../src/tracker/kind.js';
import { fakeForgejo, type FakePull } from './helpers/fake-forgejo.js';

describe('Forgejo Code Repository', () => {
  const repo = (fake: ReturnType<typeof fakeForgejo>) =>
    forgejoRepository({ baseUrl: 'https://forge.test', repo: 'owner/name', token: 'good', http: fake.http });
  const pull = (number: number, over: Partial<FakePull> = {}): FakePull => ({
    number,
    body: `body ${number}`,
    head: { ref: 'b', repo_id: 1 },
    base: { ref: 'develop', repo_id: 1 },
    state: 'open',
    ...over,
  });
  const branches = { branch: 'b', baseBranch: 'develop' };

  it('open posts a pull request from the branch onto the base', async () => {
    const fake = fakeForgejo({ issues: [] });
    const pr = await repo(fake).pullRequests!.open({ ...branches, title: 'T', body: 'B' });
    expect(pr).toEqual({ url: 'https://forge.test/owner/name/pulls/1', body: 'B' });
    expect(fake.pulls).toEqual([{ head: 'b', base: 'develop', title: 'T', body: 'B' }]);
    expect(fake.requests[0]!.auth).toBe('token good');
  });

  it('open throws when Forgejo reports no URL', async () => {
    const http: TrackerHttp = async () => new Response('{}', { status: 201 });
    const adapter = forgejoRepository({ baseUrl: 'https://forge.test', repo: 'owner/name', token: 'good', http });
    await expect(adapter.pullRequests!.open({ ...branches, title: 'T', body: 'B' })).rejects.toThrow(/no pull request URL/);
  });

  it('findOpen returns the open same-repo pull request for the branch and base, with its body', async () => {
    const fake = fakeForgejo({
      issues: [],
      pullRequests: [
        pull(1, { head: { ref: 'b', repo_id: 2 } }),
        pull(2, { state: 'closed' }),
        pull(3, { base: { ref: 'main', repo_id: 1 } }),
        pull(4, { head: { ref: 'other', repo_id: 1 } }),
        pull(5),
      ],
    });
    expect(await repo(fake).pullRequests!.findOpen(branches)).toEqual({ url: 'https://forge.test/owner/name/pulls/5', body: 'body 5' });
    expect(fake.requests.at(-1)!.path).toBe('/repos/owner/name/pulls');
  });

  it('findOpen yields null when there is none or only a fork pull request', async () => {
    expect(await repo(fakeForgejo({ issues: [] })).pullRequests!.findOpen(branches)).toBeNull();
    const forked = fakeForgejo({ issues: [], pullRequests: [pull(1, { head: { ref: 'b', repo_id: 2 } })] });
    expect(await repo(forked).pullRequests!.findOpen(branches)).toBeNull();
  });

  it('findOpen pages through more than one page of pull requests', async () => {
    const many = Array.from({ length: 60 }, (_, i) => pull(i + 1, { head: { ref: `x${i}`, repo_id: 1 } }));
    many.push(pull(61));
    expect(await repo(fakeForgejo({ issues: [], pullRequests: many })).pullRequests!.findOpen(branches)).toMatchObject({
      url: 'https://forge.test/owner/name/pulls/61',
    });
  });

  it('setBody patches the pull request body', async () => {
    const fake = fakeForgejo({ issues: [], pullRequests: [pull(5)] });
    await repo(fake).pullRequests!.setBody({ url: 'https://forge.test/owner/name/pulls/5', body: 'body 5' }, 'new');
    expect(fake.pullRequests[0]!.body).toBe('new');
    expect(fake.requests.at(-1)).toMatchObject({ method: 'PATCH', path: '/repos/owner/name/pulls/5' });
  });

  it('verify reports ok, or the failure reason', async () => {
    const fake = fakeForgejo({ issues: [] });
    const repo = (token: string) => forgejoRepository({ baseUrl: 'https://forge.test', repo: 'owner/name', token, http: fake.http });
    expect(await repo('good').verify()).toEqual({ ok: true });
    expect(await repo('bad').verify()).toMatchObject({ ok: false, reason: expect.stringContaining('401') });
  });
});

describe('parseForgejoRemote', () => {
  it.each([
    ['https://forge.example/owner/name.git', { baseUrl: 'https://forge.example', repo: 'owner/name' }],
    ['git@forge.example:owner/name.git', { baseUrl: 'https://forge.example', repo: 'owner/name' }],
    ['ssh://git@forge.example:2222/owner/name', { baseUrl: 'https://forge.example', repo: 'owner/name' }],
    ['https://forge.example:3000/owner/name.git', { baseUrl: 'https://forge.example:3000', repo: 'owner/name' }],
    ['http://forge.example/owner/name.git', { baseUrl: 'http://forge.example', repo: 'owner/name' }],
    ['http://user:pw@Forge.Example:8080/owner/name/', { baseUrl: 'http://forge.example:8080', repo: 'owner/name' }],
  ])('%s', (url, expected) => {
    expect(parseForgejoRemote(url)).toEqual(expected);
  });

  it.each(['', 'https://forge.example', 'https://forge.example/just-one'])('names no repo: %j', (url) => {
    expect(parseForgejoRemote(url)).toBeNull();
  });
});
