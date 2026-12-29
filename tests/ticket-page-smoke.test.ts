// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TicketPage } from '../web/src/components/TicketPage.js';
import type { Task, Workspace } from '../web/src/types.js';
import { cleanup, makeConfig, makeTask, makeWorkspace, mountComponent } from './component-smoke-harness.js';

function stubTicketFetch(task: Task, workspace: Workspace) {
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const path = String(input instanceof Request ? input.url : input);
    if (path === '/api/config') return new Response(JSON.stringify(makeConfig()));
    if (path === '/api/workspaces') return new Response(JSON.stringify({ workspaces: [workspace], total: 1 }));
    if (path === '/api/tasks') return new Response(JSON.stringify({ tasks: [task], total: 1 }));
    if (path === `/api/tasks/${task.id}`) return new Response(JSON.stringify(task));
    if (path === `/api/tasks/${task.id}/timeline`) return new Response(JSON.stringify({ events: [], total: 0 }));
    if (path === `/api/tasks/${task.id}/attempts/timeline`) return new Response(JSON.stringify({ attempts: [], budgetBase: 0, total: 0 }));
    if (path === `/api/tasks/${task.id}/attempts`) return new Response(JSON.stringify({ attempts: [], total: 0 }));
    if (path === `/api/tasks/${task.id}/workflow-vars`) return new Response(JSON.stringify({ workflowRef: null, workflow: null, vars: [], snapshot: null }));
    return new Response(JSON.stringify({}));
  });
}

let host: HTMLDivElement | null = null;

afterEach(cleanup);

async function renderTicket(task: Task, selection: { kind: 'none' } | { kind: 'attempt'; attemptNumber: number } = { kind: 'none' }): Promise<HTMLDivElement> {
  const workspace = makeWorkspace({ id: task.workspaceId });
  stubTicketFetch(task, workspace);
  host = await mountComponent(
    createElement(TicketPage, {
      task,
      onEdit: () => {},
      onChanged: () => {},
      onClose: () => {},
      onOpenTask: () => {},
      selection,
      onSelect: () => {},
    }),
  );
  return host;
}

describe('TicketPage smoke (issue #469)', () => {
  it('renders the ticket header and the no-attempt panel, without a progress bar with no attempts', async () => {
    const task = makeTask();

    await renderTicket(task);

    expect(host!.textContent).toContain('Fix the flaky retry test');
    expect(host!.querySelector('ol[aria-label="Task progress"]')).toBeNull();
    expect(host!.querySelector('section[aria-label="Attempt history"]')?.textContent).toContain("hasn't been attempted yet");
  });

  it('shows the No attempts yet empty state when an attempt is selected but none exist', async () => {
    const task = makeTask({ id: 43 });

    await renderTicket(task, { kind: 'attempt', attemptNumber: 1 });

    expect(host!.textContent).toContain('No attempts yet');
    expect(host!.textContent).toContain("This task hasn't run yet.");
  });

  it('shows the escalated banner for an escalated task', async () => {
    const task = makeTask({ id: 44, state: 'escalated', hasCandidate: true, escalationReason: 'escalated to human: repeated verification failures' });

    await renderTicket(task);

    expect(host!.textContent).toContain('Escalated');
    expect(host!.textContent).toContain('repeated verification failures');
    expect(host!.textContent).toContain('Accept');
    expect(host!.textContent).toContain('Retry');
  });

  it('renders the escalated actions once, in the main column rather than the sidebar Gate', async () => {
    await renderTicket(makeTask({ id: 44, state: 'escalated' }));

    const close = [...host!.querySelectorAll('button')].filter((b) => b.textContent === 'Close task');
    expect(close).toHaveLength(1);
    expect(close[0]!.closest('aside')).toBeNull();
    expect(host!.querySelector('aside')!.textContent).not.toContain('Accept');
  });
});

describe('Ticket close pending pill (ADR-0048)', () => {
  it('shows the pill on a done Task whose ticket close is still pending', async () => {
    await renderTicket(makeTask({ id: 44, state: 'done', ticketClosePending: true }));
    expect(host!.textContent).toContain('ticket close pending');
  });

  it('omits the pill when the close is not pending', async () => {
    await renderTicket(makeTask({ id: 45, state: 'done', ticketClosePending: false }));
    expect(host!.textContent).not.toContain('ticket close pending');
  });
});

describe('Ticket Escape navigation', () => {
  it('leaves an open child dialog in charge of Escape', async () => {
    const task = makeTask({ state: 'escalated' });
    stubTicketFetch(task, makeWorkspace());
    const onClose = vi.fn();
    const host = await mountComponent(createElement(TicketPage, {
      task, onEdit: () => {}, onChanged: () => {}, onClose,
      onOpenTask: () => {}, selection: { kind: 'none' }, onSelect: () => {},
    }));
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Retry…')!.click());
    expect(host.querySelector('dialog[open]')).not.toBeNull();
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('labels the mirrored Issue Workflow in the ticket properties', async () => {
    await renderTicket(makeTask({ issueWorkflow: 'wayfinder' }));

    expect(host!.textContent).toContain('Issue Workflow');
    expect(host!.textContent).toContain('wayfinder');
  });
});

describe('Ticket changed files grouped by repo (ADR-0060)', () => {
  const repoDiffs = [
    { path: '.', baseBranch: 'main', stat: '3\t1\tsrc/a.ts' },
    { path: 'services/api', baseBranch: 'develop', stat: '5\t5\tsrc/a.ts' },
    { path: 'libs/x', baseBranch: null, stat: '' },
    { path: 'libs/y', baseBranch: null, stat: '' },
  ];
  const file = (repo: string, additions: number) => ({ repo, path: 'src/a.ts', status: 'M', additions, deletions: 0, lines: [] });
  const attempt = { id: 7, taskId: 42, number: 1, state: 'completed', startedAt: 1, finishedAt: 2, cost: null, pullRequests: [] };

  function stub(task: Task, files: unknown[]) {
    stubTicketFetch(task, makeWorkspace());
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const path = String(input instanceof Request ? input.url : input);
      if (path === `/api/tasks/${task.id}/attempts`) return new Response(JSON.stringify({ attempts: [attempt], total: 1 }));
      if (path === '/api/attempts/7/diff/files') return new Response(JSON.stringify({ files, total: files.length }));
      return base(input);
    });
  }
  async function mount(task: Task, selection: unknown, onSelect = vi.fn()) {
    stub(task, [file('.', 3), file('services/api', 5)]);
    return mountComponent(createElement(TicketPage, { task, onEdit: () => {}, onChanged: () => {}, onClose: () => {}, onOpenTask: () => {}, selection: selection as never, onSelect }));
  }

  it('groups the rail by repo, counts unchanged repos and totals every repo', async () => {
    const onSelect = vi.fn();
    const el = await mount(makeTask({ isolationMode: 'direct', repoDiffs, branch: null }), { kind: 'none' }, onSelect);
    const nav = el.querySelector('aside')!;
    const groups = [...nav.querySelectorAll('[role="group"]')];
    expect(groups.map((g) => g.textContent)).toEqual([expect.stringContaining('Home Repo'), expect.stringContaining('services/api')]);
    expect(groups[1]!.textContent).toContain('base develop');
    expect(nav.textContent).toContain('2 repos unchanged');
    expect(nav.textContent).toContain('Direct mode — no worktree.');
    expect(el.textContent).toContain('+8');
    expect(el.textContent).toContain('−6');
    await act(async () => groups[1]!.querySelector('button')!.click());
    expect(onSelect).toHaveBeenCalledWith({ kind: 'file', path: 'src/a.ts', repo: 'services/api' });
  });

  it('opens the diff from the repo that owns a same-path file', async () => {
    const el = await mount(makeTask({ repoDiffs, branch: null }), { kind: 'file', path: 'src/a.ts', repo: 'services/api' });
    const pressed = [...el.querySelectorAll('aside button[aria-pressed="true"]')];
    expect(pressed).toHaveLength(1);
    expect(pressed[0]!.closest('[role="group"]')!.textContent).toContain('services/api');
    expect(el.textContent).toContain('+5');
    expect(el.textContent).toContain('services/api · base develop');
  });

  it('renders an ungrouped Task exactly as before', async () => {
    const el = await mount(makeTask({ stat: '2\t1\tsrc/a.ts', branch: 'harmonic/task-42' }), { kind: 'none' });
    expect(el.querySelector('aside [role="group"]')).toBeNull();
    expect(el.querySelector('aside')!.textContent).not.toContain('unchanged');
    expect([...el.querySelectorAll('aside button')].some((b) => b.textContent!.includes('src/a.ts'))).toBe(true);
  });
});
