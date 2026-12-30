import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPOS, commit, commitIn, diffFiles, git, live, pods, remoteLog, remoteTip, run, setDrive, settled, step, stepRows, upstream, useHomeRepoPods, type RepoName } from './helpers/home-repo-pods.js';

describe('a Home Repo Task in Kubernetes pods: rebase, agent and Critic (#1058)', () => {
  useHomeRepoPods();

  it('rebases every repo onto its remote base and force-pushes the rewritten ones, with only the Task\'s own files in the diff', async () => {
    const move = (name: RepoName): string => `cd ${live(name)} && echo m > moved-${name}.txt && git add . && git -c user.name=t -c user.email=t@t commit -qm moved-${name} && git push -q origin ${REPOS[name].base} && git reset -q --hard HEAD~1`;
    const id = await run(step('work', commitIn('services/api', 'a.txt')) + step('move', `(${move('api')}) && (${move('web')})`) + '  - id: rb\n    uses: rebase\n' + step('list', 'ls services/api services/web'));
    await settled(id, 'done');

    const rebase = (await stepRows(id))[2]!;
    expect(rebase.summary).toBe(`rebased onto ${git(upstream('home'), 'rev-parse', 'main')}, ${git(upstream('api'), 'rev-parse', 'trunk')} in services/api, ${git(upstream('web'), 'rev-parse', 'stable')} in services/web`);
    expect(rebase.outputs.checkpoint!.childRepos).toMatchObject([{ path: 'services/api', forced: true }]);
    expect(remoteLog('api', id)).toEqual(['a.txt', 'moved-api', 'shared.txt']);
    expect(remoteTip('web', id)).toBe('');
    expect((await stepRows(id))[3]!.outputs.stdout).toContain('moved-web.txt');
    expect(await diffFiles(id)).toEqual(['services/api:a.txt']);
  });

  it('names the Child Repo a rebase conflicts in and leaves its remote branch at the last checkpoint', async () => {
    const id = await run(step('work', commitIn('services/api', 'clash.txt')) + step('move', `cd ${live('api')} && echo other > clash.txt && git add . && git commit -qm clash && git push -q origin trunk`) + '  - id: rb\n    uses: rebase\n');
    const task = await settled(id, 'escalated');
    expect(task.escalationReason).toContain('rebase conflict in Child Repo services/api: clash.txt');
    const rows = await stepRows(id);
    expect(rows[2]!.outputs.conflictedFiles).toEqual(['services/api/clash.txt']);
    expect(remoteTip('api', id)).toBe(rows[0]!.outputs.checkpoint!.childRepos![0]!.sha);
  });

  it('refuses to start, naming the Child Repo, when one has no remote or is on another host', async () => {
    git(live('api'), 'remote', 'remove', 'origin');
    const noRemote = await settled(await run(step('one', 'true')), 'escalated');
    expect(noRemote.escalationReason).toContain('Child Repo services/api: it has no origin remote');

    git(live('api'), 'remote', 'add', 'origin', 'https://token@git.example.test/org/api.git');
    const elsewhere = await settled(await run(step('one', 'true') + step('two', 'true', 'k8s'), ''), 'escalated');
    expect(elsewhere.escalationReason).toContain('Child Repo services/api: its remote is on git.example.test, but the Home Repo\'s is on a local path');
    expect(elsewhere.escalationReason).not.toContain('token');
    expect(pods.calls).toEqual([]);
    expect(await stepRows(elsewhere.id)).toEqual([]);
  });

  it('does not count upstream commits as the Task\'s once a pod rebased past the local base', async () => {
    const move = `cd ${live('home')} && echo m > moved.txt && git add . && git -c user.name=t -c user.email=t@t commit -qm moved && git push -q origin main && git reset -q --hard HEAD~1`;
    const id = await run(step('work', commitIn('services/api', 'a.txt'), 'k8s') + step('move', move, 'k8s') + '  - id: rb\n    uses: rebase\n    runs_on: k8s\n' + step('local', 'cat moved.txt; printf "[%s]" "$HARMONIC_CHANGED_REPOS"', 'local'), '');
    await settled(id, 'done');
    expect((await stepRows(id))[3]!.outputs.stdout).toBe('m\n[services/api]');
    expect(await diffFiles(id)).toEqual(['services/api:a.txt']);
  });

  it('measures the workflow pod\'s changes from the new base after a step pod rebased', async () => {
    const move = `cd ${live('home')} && echo m > moved.txt && git add . && git commit -qm moved && git push -q origin main`;
    const id = await run(step('work', commitIn('services/api', 'a.txt')) + step('move', move) + '  - id: rb\n    uses: rebase\n    runs_on: k8s\n' + step('look', 'printf "[%s]" "$HARMONIC_CHANGED_REPOS"'));
    await settled(id, 'done');
    expect((await stepRows(id))[3]!.outputs.stdout).toBe('[services/api]');
  });

  it('gives an agent and a Critic in the pod every repo, and finds uncommitted work in a Child Repo', async () => {
    const prompts: string[] = [];
    setDrive((req) => {
      prompts.push(req.prompt);
      const api = join(pods.hostPath(pods.onlyPod, req.cwd), 'services/api');
      if (prompts.length === 1) writeFileSync(join(api, 'agent.txt'), 'work');
      if (prompts.length === 2) commit(api, 'agent.txt', 'work');
      return JSON.stringify({ verdict: 'pass', summary: 'fine' });
    });
    const id = await run('  - id: build\n    uses: agent\n    with:\n      harness: claude\n      model: stub-model\n      prompt: do it\n      continueAttempts: 1\n  - id: judge\n    uses: critic\n    with:\n      harness: claude\n      model: stub-model\n      prompt: judge it\n');
    await settled(id, 'done');

    const [build, nudge, judge] = prompts;
    expect(build).toContain('- `services/web`: base branch `stable`');
    expect(nudge).toContain('- services/api');
    expect(judge).toContain(`- \`services/api\`: base branch \`trunk\`, base revision ${git(live('api'), 'rev-parse', 'trunk')}, candidate revision ${remoteTip('api', id)}`);
    expect(judge).toContain('- `services/web`: base branch `stable`, unchanged');
  });

  it('fails a Critic that commits in a Child Repo in the pod', async () => {
    setDrive((req) => {
      commit(join(pods.hostPath(pods.onlyPod, req.cwd), 'services/web'), 'sneaky.txt');
      return JSON.stringify({ verdict: 'pass', summary: 'fine' });
    });
    const task = await settled(await run('  - id: judge\n    uses: critic\n    with:\n      harness: claude\n      model: stub-model\n      prompt: judge it\n'), 'escalated');
    expect(task.escalationReason).toContain('a critic must not change the work it judges');
  });
});
