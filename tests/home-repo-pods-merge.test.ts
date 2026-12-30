import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { waitFor } from './helpers.js';
import { NAMES, REPOS, commitIn, diffFiles, git, live, onBasePush, remoteTip, root, run, server, setDrive, settled, step, stepRows, upstream, useHomeRepoPods, type RepoName } from './helpers/home-repo-pods.js';

describe('a Home Repo Task in Kubernetes pods: merge (#1058)', () => {
  useHomeRepoPods();

  const MERGE = '  - id: merge\n    uses: merge\n';
  const CHECK = '  - id: check\n    uses: post-merge-check\n    with:\n      run: printf "[%s]" "$HARMONIC_CHANGED_REPOS"\n';
  const baseTip = (name: RepoName): string => git(upstream(name), 'rev-parse', REPOS[name].base);
  const parentsOf = (name: RepoName): string[] => git(upstream(name), 'log', '-1', '--format=%P', REPOS[name].base).split(' ');
  const mergeSteps = async (id: number): Promise<{ repo: string; step: string }[]> => {
    const { body } = await server.api('GET', `/api/tasks/${id}/timeline`);
    return (body.events as { kind: string; data: { payload?: { event?: string; repo: string; step: { step: string } } } }[])
      .flatMap(({ kind, data }) => (kind === 'lifecycle' && data.payload?.event === 'merge-step' ? [{ repo: data.payload.repo, step: data.payload.step.step }] : []));
  };

  it('merges every repo a pod changed into its remote base and skips the unchanged one', async () => {
    const [home, api, web] = NAMES.map(baseTip);
    const id = await run(step('work', `${commitIn('.', 'h.txt')} && ${commitIn('services/api', 'a.txt')}`) + MERGE + CHECK);
    await settled(id, 'done');

    expect(parentsOf('home')).toEqual([home, remoteTip('home', id)]);
    expect(parentsOf('api')).toEqual([api, remoteTip('api', id)]);
    expect(baseTip('web')).toBe(web);
    const [, merge, check] = await stepRows(id);
    expect(merge!.summary).toContain('into main in the Home Repo, trunk in services/api');
    expect(check!.outputs.stdout).toBe('[. services/api]');
    expect(await mergeSteps(id)).toEqual(['.', 'services/api'].flatMap((repo) => [{ repo, step: 'started' }, { repo, step: 'post-check-skipped' }]).concat(['.', 'services/api'].map((repo) => ({ repo, step: 'merged' }))));
    expect(git(live('api'), 'rev-parse', 'trunk')).toBe(api);
  });

  it('merges a Child Repo change when the Home Repo has none', async () => {
    const home = baseTip('home');
    const id = await run(step('work', commitIn('services/api', 'a.txt')) + MERGE + CHECK);
    await settled(id, 'done');
    expect(git(upstream('api'), 'show', 'trunk:a.txt')).toBe('a.txt');
    expect(baseTip('home')).toBe(home);
    expect((await stepRows(id))[2]!.outputs.stdout).toBe('[services/api]');
  });

  const clashInApi = (): string => `cd ${live('api')} && echo other > clash.txt && git add . && git commit -qm clash && git push -q origin trunk`;

  it('pushes nothing when one repo conflicts, and names it with its files', async () => {
    const [home, , web] = NAMES.map(baseTip);
    const id = await run(step('work', NAMES.map((name) => commitIn(REPOS[name].path, 'clash.txt')).join(' && ')) + step('clash', clashInApi()) + MERGE);
    const api = await waitFor(async () => (git(upstream('api'), 'log', '-1', '--format=%s', 'trunk') === 'clash' ? baseTip('api') : undefined), { timeoutMs: 30_000 });
    const task = await settled(id, 'escalated');

    expect(task.escalationReason).toContain('Child Repo services/api stopped the merge. Nothing was published.');
    expect(NAMES.map(baseTip)).toEqual([home, api, web]);
    const merge = (await stepRows(id)).at(-1)!;
    expect(merge.outcome).toBe('conflict');
    expect(merge.outputs.conflictedFiles).toEqual(['services/api/clash.txt']);
  });

  it('pushes the merge a resolve turn settled, and leaves the other repos\' merges alone', async () => {
    setDrive((req) => {
      writeFileSync(join(req.cwd, 'clash.txt'), 'both\n');
      git(req.cwd, 'add', 'clash.txt');
      return '';
    });
    const id = await run(step('work', `${commitIn('.', 'h.txt')} && ${commitIn('services/api', 'clash.txt')}`) + step('clash', clashInApi()) + MERGE);
    await settled(id, 'done');
    expect(git(upstream('api'), 'show', 'trunk:clash.txt')).toBe('both');
    expect(git(upstream('home'), 'show', 'main:h.txt')).toBe('h.txt');
  });

  it('rebuilds only the merge of a repo whose remote base moves before its push', async () => {
    const moved = join(root, 'moved');
    onBasePush('api', `[ -e ${moved} ] && exit 0\ntouch ${moved}\nunset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES\nexport GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t\ngit update-ref $ref $(git commit-tree $old^{tree} -p $old -m concurrent)`);
    const home = baseTip('home');
    const id = await run(step('work', NAMES.map((name) => commitIn(REPOS[name].path, 't.txt')).join(' && ')) + MERGE);
    await settled(id, 'done');

    expect(git(upstream('api'), 'log', '-1', '--format=%s', 'trunk^1')).toBe('concurrent');
    expect(git(upstream('api'), 'show', 'trunk:t.txt')).toBe('t.txt');
    expect(parentsOf('home')).toEqual([home, remoteTip('home', id)]);
    expect((await mergeSteps(id)).filter(({ step }) => step === 'reconciled')).toEqual([{ repo: 'services/api', step: 'reconciled' }]);
    expect((await mergeSteps(id)).filter(({ step }) => step === 'merged')).toHaveLength(3);
  });

  it('lists the pushed repos when a push fails partway, and a retry pushes only the rest', async () => {
    onBasePush('api', 'echo trunk is protected >&2; exit 1');
    const [, api, web] = NAMES.map(baseTip);
    const work = NAMES.map((name) => `(test -f ${REPOS[name].path}/t.txt || ${commitIn(REPOS[name].path, 't.txt')})`).join(' && ');
    const id = await run(step('work', work) + MERGE);
    const task = await settled(id, 'escalated');

    expect(task.escalationReason).toContain('Child Repo services/api stopped the merge. Pushed: Home Repo (into main). Not pushed: Child Repo services/api (into trunk), Child Repo services/web (into stable). Retry pushes only the rest.');
    expect(task.escalationReason).toContain("Couldn't push trunk to origin:");
    expect(task.escalationReason).toContain('trunk is protected');
    const home = baseTip('home');
    expect(git(upstream('home'), 'show', 'main:t.txt')).toBe('t.txt');
    expect([baseTip('api'), baseTip('web')]).toEqual([api, web]);

    rmSync(join(upstream('api'), 'hooks', 'pre-receive'));
    expect((await server.api('POST', `/api/tasks/${id}/retry`, { guidance: 'finish the merge', startNow: true })).status).toBe(200);
    await settled(id, 'done');

    expect(baseTip('home')).toBe(home);
    expect(git(upstream('api'), 'show', 'trunk:t.txt')).toBe('t.txt');
    expect(git(upstream('web'), 'show', 'stable:t.txt')).toBe('t.txt');
    expect((await stepRows(id)).at(-1)!.summary).toContain('into main in the Home Repo, trunk in services/api, stable in services/web');
    expect(await diffFiles(id)).toEqual(['.:t.txt', 'services/api:t.txt', 'services/web:t.txt']);
  });

  it('never skips a changed repo whose Ticket branch is gone from the remote', async () => {
    const home = baseTip('home');
    const drop = `git -C ${upstream('api')} for-each-ref --format='delete %(refname)' refs/heads/harmonic | git -C ${upstream('api')} update-ref --stdin`;
    const id = await run(step('work', `${commitIn('.', 'h.txt')} && ${commitIn('services/api', 'a.txt')}`) + step('drop', drop) + MERGE);
    const task = await settled(id, 'escalated');
    expect(task.escalationReason).toContain('Child Repo services/api stopped the merge. Nothing was published.');
    expect(task.escalationReason).toContain('is missing on origin');
    expect(baseTip('home')).toBe(home);
  });

  it('merges a Home Repo change and runs post-merge-check with every repo at its remote base', async () => {
    const id = await run(`${step('work', commitIn('.', 'h.txt'))}  - id: merge\n    uses: merge\n  - id: check\n    uses: post-merge-check\n    with:\n      run: cat h.txt services/api/shared.txt services/web/shared.txt && printf "[%s]" "$HARMONIC_CHANGED_REPOS"\n`);
    await settled(id, 'done');
    expect((await stepRows(id))[2]!.outputs.stdout).toBe('h.txt\napi\nweb\n[.]');
    expect(await diffFiles(id)).toEqual(['.:h.txt']);
  });
});
