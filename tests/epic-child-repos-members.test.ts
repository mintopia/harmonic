import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { waitFor } from './helpers.js';
import {
  API,
  BOTH_MEMBERS,
  EPIC,
  EPIC_REF,
  LIB,
  WEB,
  api,
  commitFile,
  drives,
  epic,
  epicWorkflow,
  errors,
  git,
  hasEpic,
  home,
  integrate,
  lib,
  memberId,
  poll,
  reconcile,
  repos,
  root,
  runMember,
  saveEpicWorkflow,
  server,
  setAgentTurn,
  steps,
  tip,
  useEpicChildRepos,
  web,
  workspaceId,
} from './helpers/epic-child-repos.js';

describe('Epic Members across Child Repos (#1057)', () => {
  useEpicChildRepos();

  it('cuts the Epic in every repo, merges two Members into different Child Repos, integrates them together, then leaves the Epic alone', async () => {
    const bases = { home: tip(home), api: tip(api), web: tip(web), lib: tip(lib) };
    const seen = join(root, 'seen.txt');
    await saveEpicWorkflow(epicWorkflow(`${BOTH_MEMBERS} && printf "[%s]" "$HARMONIC_CHANGED_REPOS" > ${seen}`, 1, BOTH_MEMBERS));
    await poll();
    await poll();

    expect(repos().map((dir) => tip(dir, EPIC))).toEqual(Object.values(bases));
    expect((await steps('branch-created')).sort()).toEqual([LIB, API, WEB, undefined]);

    await runMember('Api member');
    await runMember('Web member');

    expect((await server.app.ctx.tasks.get(await memberId('Api member'))).repos?.map(({ path, baseBranch }) => [path, baseBranch])).toEqual([['.', EPIC], [LIB, EPIC], [API, EPIC], [WEB, EPIC]]);
    expect([tip(api), tip(web), tip(lib)]).toEqual([bases.api, bases.web, bases.lib]);
    expect(git(api, 'show', `${EPIC}:api.txt`)).toBe('api.txt');
    expect(git(web, 'show', `${EPIC}:web.txt`)).toBe('web.txt');
    expect(await server.app.ctx.epicService.epicDiff(workspaceId, EPIC_REF)).toContain(`+++ b/${API}/api.txt`);

    await integrate();

    const integrated = await epic();
    expect(integrated.integrate.held).toBeNull();
    expect(integrated.state).toBe('integrated');
    expect(readFileSync(seen, 'utf8')).toBe(`[${API} ${WEB}]`);
    expect(readFileSync(join(api, 'api.txt'), 'utf8')).toBe('api.txt\n');
    expect(readFileSync(join(web, 'web.txt'), 'utf8')).toBe('web.txt\n');
    expect(git(api, 'log', '-1', '--format=%P', 'trunk').split(' ')[0]).toBe(bases.api);
    expect(git(web, 'log', '-1', '--format=%P', 'stable').split(' ')[0]).toBe(bases.web);
    expect([tip(home, 'main~1'), tip(lib)]).toEqual([bases.home, bases.lib]);
    expect(git(home, 'show', '--format=', '--name-only', 'main')).toBe('tickets/spec.md');
    expect(repos().map(hasEpic)).toEqual([false, false, false, false]);
    expect(await steps('merged')).toEqual([API, WEB]);
    expect((await steps('retired')).sort()).toEqual([LIB, API, WEB, undefined]);
    expect(integrated.mergeSteps.filter(({ step }) => step === 'started')).toHaveLength(2);
    const diff = await server.app.ctx.epicService.epicDiff(workspaceId, EPIC_REF);
    expect(diff).toContain(`+++ b/${API}/api.txt`);
    expect(diff).toContain(`+++ b/${WEB}/web.txt`);
    expect(repos().map((dir) => git(dir, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length)).toEqual([1, 1, 1, 1]);

    await integrate();

    expect(await steps('branch-created')).toHaveLength(4);
    expect(repos().map(hasEpic)).toEqual([false, false, false, false]);
    expect(await server.app.ctx.epicService.epicDiff(workspaceId, EPIC_REF)).toBe(diff);
  });

  it('closes the spec of an integrated Epic with a commit on the base branch (#1071)', async () => {
    await poll();
    await runMember('Api member');
    await runMember('Web member');
    writeFileSync(join(home, 'operator.txt'), 'staged by the operator\n');
    git(home, 'add', 'operator.txt');

    await integrate();

    expect((await epic()).state).toBe('integrated');
    expect(errors.mock.calls.filter(([message]) => String(message).includes('close failed'))).toEqual([]);
    expect(git(home, 'show', 'main:tickets/spec.md')).toBe('# Whole thing\n\nBoth members work together.\n\n**Status:** closed');
    expect(git(home, 'show', '--format=', '--name-only', 'main')).toBe('tickets/spec.md');
    expect(git(home, 'status', '--porcelain')).toBe('A  operator.txt');

    await poll();
    expect((await epic()).state).toBe('integrated');
    expect((await server.app.ctx.epicService.listEpicTickets(workspaceId)).find(({ ref }) => ref === EPIC_REF)?.state).toBe('closed');
  });

  it('gives a Child Repo switched on during the Epic its branch then, and leaves one switched off alone', async () => {
    await server.app.ctx.workspaces.update(workspaceId, { disabledChildRepos: [WEB, LIB] });
    await poll();
    expect(repos().map(hasEpic)).toEqual([true, true, false, false]);
    await runMember('Api member');

    await server.app.ctx.workspaces.update(workspaceId, { disabledChildRepos: [LIB] });
    await runMember('Web member');

    expect(git(web, 'show', `${EPIC}:web.txt`)).toBe('web.txt');
    expect(git(web, 'log', '--format=%s', 'stable')).not.toContain('web.txt');
    expect(await steps('branch-created')).toEqual([undefined, API, WEB]);
    await integrate();
    expect((await epic()).state).toBe('integrated');
    expect(existsSync(join(web, 'web.txt'))).toBe(true);
  });

  it('cuts a newly switched-on Child Repo on the next poll even when no Member is waiting to start', async () => {
    await server.app.ctx.workspaces.update(workspaceId, { disabledChildRepos: [WEB, LIB] });
    await poll();
    for (const title of ['Api member', 'Web member']) await server.app.ctx.tasks.setState(await memberId(title), 'escalated');
    await server.app.ctx.workspaces.update(workspaceId, { disabledChildRepos: [LIB] });

    await reconcile();

    expect(repos().map(hasEpic)).toEqual([true, true, true, false]);
  });

  it('refreshes the Epic branch of every repo whose base moved', async () => {
    await poll();
    const moved = commitFile(api, 'later.txt', 'later\n');
    await reconcile();
    expect(tip(api, EPIC)).toBe(moved);
  });

  it('gives each repo its own corrective turn when a refresh conflicts in two of them', async () => {
    await poll();
    for (const [dir, base] of [[api, 'trunk'], [web, 'stable']] as const) {
      git(dir, 'switch', '-q', EPIC);
      commitFile(dir, 'shared.txt', 'epic\n');
      git(dir, 'switch', '-q', base);
      commitFile(dir, 'shared.txt', 'base\n');
    }
    setAgentTurn(({ cwd }) => { commitFile(cwd, 'shared.txt', 'resolved\n'); });

    await reconcile();

    await waitFor(async () => (repos().every((dir) => git(dir, 'rev-list', '--count', 'HEAD', '--not', EPIC) === '0') ? true : undefined));
    expect(new Set(drives.map(({ cwd }) => cwd)).size).toBe(2);
    expect([api, web].map((dir) => git(dir, 'show', `${EPIC}:shared.txt`))).toEqual(['resolved', 'resolved']);
  });
});
