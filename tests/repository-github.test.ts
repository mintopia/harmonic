import { describe, it, expect } from 'vitest';
import { githubRepository } from '../src/repository/github.js';

const branches = { branch: 'b', baseBranch: 'main' };

function recording(reply: string) {
  const calls: Array<{ args: string[]; cwd: string }> = [];
  const run = async (args: string[], cwd: string) => (calls.push({ args, cwd }), reply);
  return { calls, run };
}

describe('GitHub Code Repository', () => {
  it('open creates a PR from the branch onto the base and returns its URL and body', async () => {
    const { calls, run } = recording('https://github.com/o/r/pull/12\n');
    const pr = await githubRepository('/repo', run).pullRequests!.open({ ...branches, title: 'T', body: 'B' });
    expect(pr).toEqual({ url: 'https://github.com/o/r/pull/12', body: 'B' });
    expect(calls).toEqual([{ args: ['pr', 'create', '--head', 'b', '--base', 'main', '--title', 'T', '--body', 'B'], cwd: '/repo' }]);
  });

  it.each(['', 'no url here\n'])('open throws when gh prints no URL: %j', async (reply) => {
    const { run } = recording(reply);
    await expect(githubRepository('/repo', run).pullRequests!.open({ ...branches, title: 'T', body: 'B' })).rejects.toThrow(/no pull request URL/);
  });

  it('findOpen lists open PRs for the branch and ignores fork PRs', async () => {
    const { calls, run } = recording(
      JSON.stringify([
        { url: 'https://github.com/o/r/pull/3', body: 'fork', isCrossRepository: true },
        { url: 'https://github.com/o/r/pull/4', body: 'mine', isCrossRepository: false },
      ]),
    );
    expect(await githubRepository('/repo', run).pullRequests!.findOpen(branches)).toEqual({ url: 'https://github.com/o/r/pull/4', body: 'mine' });
    expect(calls).toEqual([
      {
        args: ['pr', 'list', '--head', 'b', '--base', 'main', '--state', 'open', '--json', 'url,body,isCrossRepository', '--limit', '100'],
        cwd: '/repo',
      },
    ]);
  });

  it('findOpen yields null when there is none or only a fork PR', async () => {
    expect(await githubRepository('/repo', async () => '[]').pullRequests!.findOpen(branches)).toBeNull();
    const fork = JSON.stringify([{ url: 'https://github.com/o/r/pull/3', body: '', isCrossRepository: true }]);
    expect(await githubRepository('/repo', async () => fork).pullRequests!.findOpen(branches)).toBeNull();
  });

  it('findOpen rejects a reply that is not the expected shape', async () => {
    await expect(githubRepository('/repo', async () => '{"nope":1}').pullRequests!.findOpen(branches)).rejects.toThrow();
  });

  it('setBody patches through the REST API with -f so an @-prefixed body is not read as a file', async () => {
    const { calls, run } = recording('{}');
    await githubRepository('/repo', run).pullRequests!.setBody({ url: 'https://ghe.example/o/r/pull/12', body: 'old' }, '@new');
    expect(calls).toEqual([
      { args: ['api', '--method', 'PATCH', '--hostname', 'ghe.example', 'repos/o/r/pulls/12', '-f', 'body=@new'], cwd: '/repo' },
    ]);
  });

  it('setBody rejects a URL that is not a pull request', async () => {
    await expect(githubRepository('/repo', async () => '').pullRequests!.setBody({ url: 'https://github.com/o/r', body: '' }, 'x')).rejects.toThrow(/Not a GitHub/);
  });

  it('verify reports ok, or the failure reason', async () => {
    expect(await githubRepository('/repo', async () => '{}').verify()).toEqual({ ok: true });
    const failing = githubRepository('/repo', async () => {
      throw new Error('gh: not logged in');
    });
    expect(await failing.verify()).toEqual({ ok: false, reason: 'gh: not logged in' });
  });
});
