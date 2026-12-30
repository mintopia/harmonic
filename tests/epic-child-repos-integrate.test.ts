import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  finishMembers,
  git,
  hasEpic,
  home,
  integrate,
  memberId,
  poll,
  repos,
  saveEpicWorkflow,
  server,
  setAgentTurn,
  settled,
  steps,
  tip,
  useEpicChildRepos,
  web,
  workspaceId,
} from './helpers/epic-child-repos.js';

describe('Epic integration across Child Repos (#1057)', () => {
  useEpicChildRepos();

  it('runs the Epic resolve agent over every repo and verifies its commit in a Child Repo', async () => {
    await saveEpicWorkflow(epicWorkflow(`${BOTH_MEMBERS} && test -f ${WEB}/fixed.txt`, 2));
    await poll();
    await finishMembers();
    setAgentTurn(({ cwd }) => { commitFile(join(cwd, WEB), 'fixed.txt', 'fixed\n'); });

    await integrate();

    expect((await epic()).integrate.held).toBeNull();
    expect(drives).toHaveLength(1);
    expect(drives[0]!.prompt).toContain(`\`${WEB}\`: base branch \`stable\``);
    expect(readFileSync(join(web, 'fixed.txt'), 'utf8')).toBe('fixed\n');
  });

  it('publishes nothing when one repo conflicts, and integrates every repo on the retry', async () => {
    await server.app.ctx.settingsStore.updateGlobal({ defaults: { conflictResolveTurns: 1 } });
    await poll();
    await finishMembers();
    git(web, 'switch', '-q', EPIC);
    commitFile(web, 'shared.txt', 'epic\n');
    git(web, 'switch', '-q', 'stable');
    // Moving the base inside the workflow keeps the refresh from meeting the conflict first.
    await saveEpicWorkflow(epicWorkflow(`cd ${web} && if ! grep -q base shared.txt; then echo base > shared.txt && git -c user.name=T -c user.email=t@e.st commit -qam base; fi`));
    const before = [tip(api), tip(home)];

    await integrate();

    expect((await epic()).integrate.held).not.toBeNull();
    expect([tip(api), tip(home)]).toEqual(before);
    expect(repos().map(hasEpic)).toEqual([true, true, true, true]);

    setAgentTurn(({ cwd }) => { writeFileSync(join(cwd, 'shared.txt'), 'base\nepic\n'); git(cwd, 'add', '-A'); if (cwd.includes('epic-refresh')) git(cwd, 'commit', '-q', '--no-edit'); });
    await server.app.ctx.epicService.retryEpic(workspaceId, EPIC_REF, 'try again', 'fresh');
    await settled();

    expect((await epic()).state).toBe('integrated');
    expect(existsSync(join(api, 'api.txt'))).toBe(true);
    expect(readFileSync(join(web, 'shared.txt'), 'utf8')).toBe('base\nepic\n');
    expect(repos().map(hasEpic)).toEqual([false, false, false, false]);
  });

  it('merges only the rest after an interrupted publish', async () => {
    await poll();
    await finishMembers();
    git(api, 'merge', '-q', '--no-ff', '-m', 'published before the crash', EPIC);
    const published = tip(api);

    await integrate();

    expect((await epic()).state).toBe('integrated');
    expect(tip(api)).toBe(published);
    expect(existsSync(join(web, 'web.txt'))).toBe(true);
    expect(repos().map(hasEpic)).toEqual([false, false, false, false]);
    const diff = await server.app.ctx.epicService.epicDiff(workspaceId, EPIC_REF);
    expect(diff).toContain(`+++ b/${API}/api.txt`);
    expect(diff).toContain(`+++ b/${WEB}/web.txt`);
  });

  it('shows every repo in the diff when a crash follows the last publish', async () => {
    await poll();
    await finishMembers();
    git(home, 'switch', '-q', EPIC);
    commitFile(home, 'home.txt', 'home\n');
    git(home, 'switch', '-q', 'main');
    for (const dir of [home, api, web]) git(dir, 'merge', '-q', '--no-ff', '-m', 'published before the crash', EPIC);

    await integrate();

    expect((await epic()).state).toBe('integrated');
    const diff = await server.app.ctx.epicService.epicDiff(workspaceId, EPIC_REF);
    for (const file of ['home.txt', `${API}/api.txt`, `${WEB}/web.txt`]) expect(diff).toContain(`+++ b/${file}`);
    expect((await steps('merged')).sort()).toEqual([API, WEB, undefined]);
  });

  it('starts the checks from clean worktrees when a crash left dirty ones behind', async () => {
    await poll();
    await finishMembers();
    const left = join(server.dataDir, 'worktrees', `epic-${workspaceId}-0`);
    git(home, 'worktree', 'add', left, EPIC);
    git(web, 'worktree', 'add', join(left, WEB), EPIC);
    writeFileSync(join(left, WEB, 'half-done.txt'), 'x\n');
    writeFileSync(join(left, WEB, 'shared.txt'), 'x\n');
    await saveEpicWorkflow(epicWorkflow(`${BOTH_MEMBERS} && test ! -e ${WEB}/half-done.txt && grep -q stable ${WEB}/shared.txt`));

    await integrate();

    expect((await epic()).state).toBe('integrated');
  });

  it('holds the Epic for the operator when a Child Repo worktree cannot be added, and recovers on retry', async () => {
    await poll();
    await finishMembers();
    const ignoreOnEpic = (content: string): void => {
      git(home, 'switch', '-q', EPIC);
      writeFileSync(join(home, '.gitignore'), content);
      git(home, 'commit', '-q', '-m', 'ignore rules', '.gitignore');
      git(home, 'switch', '-q', 'main');
    };
    ignoreOnEpic(`/${API}/\n/${LIB}/\n`);

    await integrate();
    expect((await epic()).integrate.held).not.toBeNull();
    expect(existsSync(join(api, 'api.txt'))).toBe(false);

    ignoreOnEpic(`/${API}/\n/${WEB}/\n/${LIB}/\n`);
    await server.app.ctx.epicService.retryEpic(workspaceId, EPIC_REF, 'try again', 'fresh');
    await settled();
    expect((await epic()).state).toBe('integrated');
  });

  it('waits rather than integrating without a changed Child Repo that is on a detached HEAD', async () => {
    await poll();
    await finishMembers();
    git(web, 'switch', '-q', '--detach');
    const before = tip(api);

    await integrate();
    expect(tip(api)).toBe(before);
    expect((await epic()).state).not.toBe('integrated');

    git(web, 'switch', '-q', 'stable');
    await integrate();
    expect((await epic()).state).toBe('integrated');
  });

  it('completes an all-direct Epic in place, with no Epic branch in any repo', async () => {
    await server.app.ctx.workspaces.update(workspaceId, { isolationMode: 'direct' });
    await poll();
    for (const title of ['Api member', 'Web member']) await server.app.ctx.tasks.setState(await memberId(title), 'done');
    await integrate();

    expect((await epic()).state).toBe('integrated');
    expect(await steps('completed-in-place')).toHaveLength(1);
    expect(repos().map(hasEpic)).toEqual([false, false, false, false]);
  });
});
