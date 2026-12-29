// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { Metrics } from '../web/src/components/ticket/Metrics.js';
import type { AttemptSummary } from '../web/src/types.js';
import { cleanup, makeTask, mountComponent } from './component-smoke-harness.js';

afterEach(cleanup);

const run = (pullRequests: AttemptSummary['pullRequests']): AttemptSummary => ({
  pullRequestUrl: pullRequests[0]?.url ?? null, pullRequests, id: 1, taskId: 1, number: 1, state: 'completed', reason: null, stopReason: null, sessionId: null, prompt: null,
  branch: null, baseBranch: null, usage: null, cost: null, startedAt: 0, finishedAt: 10,
});
const mount = (runs: AttemptSummary[]) => mountComponent(createElement(Metrics, { task: makeTask(), runs, live: new Map(), now: 100 }));

describe('Metrics PR / MR', () => {
  it('shows one PR as a single Open link', async () => {
    const host = await mount([run([{ repo: '.', url: 'https://github.com/o/r/pull/9' }])]);
    const link = host.querySelector('a');
    expect(host.textContent).toContain('PR / MR');
    expect(link?.textContent).toBe('Open');
    expect(link?.getAttribute('aria-label')).toBe('Open the PR / MR (opens in a new tab)');
  });

  it('lists every PR with its repo and number, each opening in a new tab', async () => {
    const host = await mount([run([{ repo: '.', url: 'https://github.com/o/r/pull/9' }, { repo: 'services/api', url: 'https://github.com/o/api/pull/3' }])]);
    const links = [...host.querySelectorAll('a')];
    expect(links.map((a) => a.textContent)).toEqual(['Home Repo #9', 'services/api #3']);
    expect(links.map((a) => a.getAttribute('aria-label'))).toEqual(['Open the PR / MR for Home Repo #9 (opens in a new tab)', 'Open the PR / MR for services/api #3 (opens in a new tab)']);
    expect(links.every((a) => a.target === '_blank')).toBe(true);
  });

  it('shows nothing when no Attempt opened a PR', async () => {
    const host = await mount([run([])]);
    expect(host.querySelector('a')).toBeNull();
  });
});
