import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ne } from 'drizzle-orm';
import { workflowStepRuns } from '../src/db/schema.js';
import { verifyPass } from '../src/repository-proxy/pass.js';
import { waitFor } from './helpers.js';
import { NAMES, REPOS, branchOf, commitIn, diffFiles, git, live, onBasePush, pods, proxyKey, remoteLog, remoteTip, root, run, server, settled, step, stepRows, upstream, useHomeRepoPods } from './helpers/home-repo-pods.js';

describe('a Home Repo Task in Kubernetes pods: checkpoint and handover (#1058)', () => {
  useHomeRepoPods();

  it('clones every repo at its path with its own pass, and pushes only the changed ones after each step', async () => {
    const id = await run(
      step('look', 'cat shared.txt services/api/shared.txt services/web/shared.txt; printf "[%s]" "$HARMONIC_CHANGED_REPOS"') +
        step('work', `${commitIn('.', 'h.txt')} && ${commitIn('services/api', 'a.txt')}`) +
        step('changed', 'echo draft > services/web/draft.txt; printf "[%s]" "$HARMONIC_CHANGED_REPOS"') +
        step('after', 'printf "[%s]" "$HARMONIC_CHANGED_REPOS"; rm services/web/draft.txt') +
        step('leak', 'env'),
    );
    await settled(id, 'done');

    const [look, work, changed, after, leak] = await stepRows(id);
    expect(look!.outputs.stdout).toBe('home\napi\nweb\n[]');
    expect(look!.outputs.checkpoint).not.toHaveProperty('childRepos');
    expect(work!.outputs.checkpoint).toMatchObject({ sha: remoteTip('home', id), childRepos: [{ path: 'services/api', sha: remoteTip('api', id), forced: false, files: 1 }] });
    expect(changed!.outputs.stdout).toBe('[. services/api]');
    expect(changed!.outputs.checkpoint).not.toHaveProperty('childRepos');
    expect(after!.outputs.stdout).toBe('[. services/api services/web]');
    expect(remoteLog('api', id)).toEqual(['a.txt', 'shared.txt']);
    expect(remoteTip('web', id)).toBe('');

    const passes = Object.values(pods.issuedSecrets[0]!).filter((value) => value !== 'oauth-token');
    const covered = passes.map((token) => verifyPass(token, proxyKey)).map((verdict) => (verdict.ok ? { ...verdict.pass, expiresAt: 0 } : verdict));
    expect(covered).toEqual(NAMES.map((name) => ({ codeRepository: upstream(name), baseBranch: REPOS[name].base, ticketBranch: branchOf(id), expiresAt: 0 })));
    expect(leak!.outputs.stdout.match(/^HARMONIC_PASS.*$/gm)!.sort()).toEqual(['HARMONIC_PASS=***', 'HARMONIC_PASS_1=***', 'HARMONIC_PASS_2=***']);
    for (const pass of passes) {
      expect(JSON.stringify(await stepRows(id))).not.toContain(pass);
      expect(JSON.stringify(pods.execs)).not.toContain(pass);
    }
    expect(pods.pods.size + pods.secrets.size).toBe(0);
    expect(await diffFiles(id)).toEqual(['.:h.txt', 'services/api:a.txt']);
  });

  it('restores every repo from its last checkpoint when a pod is lost', async () => {
    let lost = 0;
    pods.deletesPodDuring = (script) => script.includes('LOSE') && lost++ === 0;
    const id = await run(step('work', `${commitIn('.', 'h.txt')} && ${commitIn('services/api', 'a.txt')}`) + step('again', `: LOSE; cat h.txt services/api/a.txt services/web/shared.txt && ${commitIn('services/web', 'w.txt')}`));
    await settled(id, 'done');

    expect(lost).toBe(2);
    expect(pods.issuedSecrets).toHaveLength(2);
    expect((await stepRows(id))[1]!.outputs.stdout).toBe('h.txt\na.txt\nweb\n');
    expect(remoteLog('api', id)).toEqual(['a.txt', 'shared.txt']);
    expect(remoteLog('web', id)).toEqual(['w.txt', 'shared.txt']);
  });

  it('hands every repo from one step pod to the next', async () => {
    const id = await run(step('one', commitIn('services/api', 'a.txt'), 'k8s') + step('two', `test -f services/api/a.txt && ${commitIn('services/api', 'b.txt')}`, 'k8s') + step('three', 'cat services/api/a.txt services/api/b.txt', 'k8s'), '');
    await settled(id, 'done');
    expect((await stepRows(id))[2]!.outputs.stdout).toBe('a.txt\nb.txt\n');
    expect(remoteLog('api', id)).toEqual(['b.txt', 'a.txt', 'shared.txt']);
  });

  it('picks up a step pod\'s Child Repo commits in the workflow pod', async () => {
    const id = await run(step('one', 'true') + step('two', commitIn('services/api', 'a.txt'), 'k8s') + step('three', 'cat services/api/a.txt services/web/shared.txt'));
    await settled(id, 'done');
    expect((await stepRows(id))[2]!.outputs.stdout).toBe('a.txt\nweb\n');
  });

  it('hands over every repo when local and Kubernetes steps mix', async () => {
    const agentWork = JSON.stringify({
      writeFiles: { 'services/api/a.txt': 'a.txt\n' },
      commit: false,
      gitExec: [['-C', 'services/api', 'add', '-A'], ['-C', 'services/api', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a.txt']],
    });
    const id = await run(
      '  - id: local-one\n    uses: agent\n    with:\n      harness: claude\n      model: stub-model\n' +
        step('pod-two', `cat services/api/a.txt services/web/shared.txt && ${commitIn('.', 'h.txt')} && ${commitIn('services/web', 'w.txt')}`, 'k8s') +
        step('local-three', 'cat h.txt services/api/a.txt services/web/w.txt; printf "[%s]" "$HARMONIC_CHANGED_REPOS"') +
        '  - id: keep\n    uses: artifact\n',
      '',
      agentWork,
    );
    await settled(id, 'done');

    const rows = await stepRows(id);
    expect(rows[1]!.outputs.stdout).toBe('a.txt\nweb\n');
    expect(rows[1]!.outputs.checkpoint!.childRepos).toEqual([{ path: 'services/web', sha: remoteTip('web', id), forced: false, files: 1 }]);
    expect(rows[2]!.outputs.stdout).toBe('h.txt\na.txt\nw.txt\n[. services/api services/web]');
    expect(remoteLog('api', id)).toEqual(['a.txt', 'shared.txt']);
    expect(await diffFiles(id)).toEqual(['.:h.txt', 'services/api:a.txt', 'services/web:w.txt']);
  });

  it('never overwrites a step pod\'s Child Repo commits when the workflow pod could not read the remote', async () => {
    let syncs = 0;
    pods.onHostBeforeCommand = (script) => {
      const childSync = script.includes('reset -q --hard') && script.includes('ls-remote');
      if (childSync && syncs++ === 0) renameSync(upstream('api'), `${upstream('api')}.away`);
      else if (existsSync(`${upstream('api')}.away`)) renameSync(`${upstream('api')}.away`, upstream('api'));
    };
    const id = await run(step('one', commitIn('services/api', 'a.txt')) + step('two', commitIn('services/api', 'b.txt'), 'k8s') + step('three', 'true'));
    const task = await settled(id, 'escalated');
    if (existsSync(`${upstream('api')}.away`)) renameSync(`${upstream('api')}.away`, upstream('api'));
    expect(syncs).toBeGreaterThan(0);
    expect(task.escalationReason).toContain('Child Repo services/api');
    expect(remoteLog('api', id)).toEqual(['b.txt', 'a.txt', 'shared.txt']);
  });

  it('resumes a mixed workflow from the last checkpoint when the local worktree missed it', async () => {
    onBasePush('home', 'exit 1');
    const id = await run(step('pod-one', `${commitIn('.', 'h.txt')} && ${commitIn('services/api', 'a.txt')}`, 'k8s') + step('local-two', 'test -f services/api/a.txt', 'local') + '  - id: merge\n    uses: merge\n', '');
    await settled(id, 'escalated');
    const tree = join(root, 'data', 'worktrees', `task-${id}`);
    git(join(tree, 'services/api'), 'reset', '-q', '--hard', 'trunk');
    await server.app.ctx.asyncDb.write((db) => db.delete(workflowStepRuns).where(ne(workflowStepRuns.stepId, 'pod-one')).run());
    rmSync(join(upstream('home'), 'hooks', 'pre-receive'));
    expect((await server.api('POST', `/api/tasks/${id}/accept`)).status).toBeLessThan(300);
    await waitFor(async () => ((await server.api('GET', `/api/tasks/${id}`)).body.state === 'done' ? true : undefined), { timeoutMs: 30_000 });
    expect(remoteLog('api', id)).toEqual(['a.txt', 'shared.txt']);
    expect(git(upstream('api'), 'show', 'trunk:a.txt')).toBe('a.txt');
  });

  it('names a Child Repo whose clone or push fails, and still saves the others', async () => {
    writeFileSync(join(upstream('api'), 'hooks', 'pre-receive'), '#!/bin/sh\necho no pushes today >&2\nexit 1\n', { mode: 0o755 });
    const id = await run(step('work', `${commitIn('services/api', 'a.txt')} && ${commitIn('services/web', 'w.txt')}`));
    const task = await settled(id, 'escalated');
    expect(task.escalationReason).toContain('checkpoint push failed: Child Repo services/api:');
    expect(remoteLog('web', id)).toEqual(['w.txt', 'shared.txt']);

    git(live('api'), 'checkout', '-q', '-b', 'never-pushed');
    const unpushed = await settled(await run(step('one', 'true')), 'escalated');
    expect(unpushed.escalationReason).toContain('cloning Child Repo services/api through the Repository Proxy failed');
    expect(pods.pods.size + pods.secrets.size).toBe(0);
  });
});
