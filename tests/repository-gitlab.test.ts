import { describe, it, expect } from 'vitest';
import { gitlabRepository } from '../src/repository/gitlab.js';

const branches = { branch: 'b', baseBranch: 'main' };

function recording(reply: string) {
  const calls: Array<{ args: string[]; cwd: string }> = [];
  const run = async (args: string[], cwd: string) => (calls.push({ args, cwd }), reply);
  return { calls, run };
}

const mr = (iid: number, over: Record<string, unknown> = {}) => ({
  web_url: `https://gitlab.example/g/r/-/merge_requests/${iid}`,
  description: `body ${iid}`,
  source_project_id: 5,
  target_project_id: 5,
  ...over,
});

describe('GitLab Code Repository', () => {
  it('open creates an MR from the branch onto the base and returns its URL and body', async () => {
    const output = 'Creating merge request for b into main in g/r\n\n!7 T\nhttps://gitlab.example/g/r/-/merge_requests/7\n';
    const { calls, run } = recording(output);
    const repo = gitlabRepository('/repo', run);
    expect(repo.kind).toBe('gitlab');
    expect(await repo.pullRequests!.open({ ...branches, title: 'T', body: 'B' })).toEqual({
      url: 'https://gitlab.example/g/r/-/merge_requests/7',
      body: 'B',
    });
    expect(calls).toEqual([
      { args: ['mr', 'create', '--source-branch', 'b', '--target-branch', 'main', '--title', 'T', '--description', 'B', '--yes'], cwd: '/repo' },
    ]);
  });

  it('open throws when glab prints no URL', async () => {
    await expect(gitlabRepository('/repo', async () => 'nothing\n').pullRequests!.open({ ...branches, title: 'T', body: 'B' })).rejects.toThrow(/no merge request URL/);
  });

  it('findOpen lists MRs for the branch and ignores ones from another project', async () => {
    const { calls, run } = recording(JSON.stringify([mr(3, { source_project_id: 9 }), mr(4, { description: null }), mr(6)]));
    expect(await gitlabRepository('/repo', run).pullRequests!.findOpen(branches)).toEqual({
      url: 'https://gitlab.example/g/r/-/merge_requests/4',
      body: '',
    });
    expect(calls).toEqual([
      { args: ['mr', 'list', '--source-branch', 'b', '--target-branch', 'main', '--output', 'json', '--per-page', '100'], cwd: '/repo' },
    ]);
  });

  it('findOpen reuses the description of the match', async () => {
    const found = await gitlabRepository('/repo', async () => JSON.stringify([mr(8)])).pullRequests!.findOpen(branches);
    expect(found).toEqual({ url: 'https://gitlab.example/g/r/-/merge_requests/8', body: 'body 8' });
  });

  it.each(['', '  \n', '[]', JSON.stringify([mr(3, { target_project_id: 9 })])])('findOpen yields null for %j', async (reply) => {
    expect(await gitlabRepository('/repo', async () => reply).pullRequests!.findOpen(branches)).toBeNull();
  });

  it('setBody updates the MR description by iid', async () => {
    const { calls, run } = recording('');
    await gitlabRepository('/repo', run).pullRequests!.setBody({ url: 'https://gitlab.example/g/r/-/merge_requests/7', body: 'old' }, 'new');
    expect(calls).toEqual([{ args: ['mr', 'update', '7', '--description', 'new', '--yes'], cwd: '/repo' }]);
  });

  it('verify reports ok, or the failure reason', async () => {
    expect(await gitlabRepository('/repo', async () => '').verify()).toEqual({ ok: true });
    const failing = gitlabRepository('/repo', async () => {
      throw new Error('glab: not logged in');
    });
    expect(await failing.verify()).toEqual({ ok: false, reason: 'glab: not logged in' });
  });
});
