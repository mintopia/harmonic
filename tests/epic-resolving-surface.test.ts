// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Epic } from '../web/src/epic-model.js';
import { trackerRef } from '../src/tracker/adapter.js';
import { cleanup, flush, mountComponent } from './component-smoke-harness.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const current: { epic: Epic | null } = { epic: null };

vi.mock('../web/src/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/src/api')>();
  const pending = new Promise<never>(() => {});
  const api = new Proxy(real.api, {
    get: (target, key) => (key === 'epic' ? () => Promise.resolve(current.epic) : key in target ? () => pending : undefined),
  });
  return { ...real, api };
});

const { EpicPage } = await import('../web/src/components/EpicPage.js');

const SENTENCE = 'Conflict resolution in progress: an agent is merging develop into epic/5. Integration waits until it finishes.';

function epic(integrate: Epic['integrate']): Epic {
  return {
    ref: trackerRef(5),
    title: 'Resolving',
    kind: 'spec',
    state: 'open',
    description: '',
    createdAt: 0,
    updatedAt: 0,
    baseBranch: 'develop',
    dependsOn: [],
    members: [],
    ready: [],
    integration: { branch: 'epic/5', exists: true, tip: 'abc123' },
    verification: { status: 'pending', configured: true },
    integrate,
    mergeSteps: [],
    timelineEvents: [],
    foldedCount: 0,
    memberCount: 0,
    inPlace: false,
  };
}

async function render(integrate: Epic['integrate']) {
  current.epic = epic(integrate);
  const host = await mountComponent(
    createElement(EpicPage, { epicRef: trackerRef(5), workspaceId: 1, onClose: () => {}, onOpenTask: () => {}, selection: { kind: 'none' }, onSelect: () => {} }),
  );
  await flush();
  return host;
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
});
afterEach(cleanup);

describe('Epic page conflict resolution notice', () => {
  it('shows the resolving sentence as a status without escalation actions', async () => {
    const host = await render({ inFlight: false, held: null, resolving: SENTENCE });
    const status = host.querySelector('[role="status"][aria-label="Epic conflict resolution"]');
    expect(status?.textContent).toContain('Resolving conflict');
    expect(status?.textContent).toContain(SENTENCE);
    expect(status?.querySelector('button')).toBeNull();
    expect(host.querySelector('[aria-label="Epic escalation actions"]')).toBeNull();
  });

  it('is absent when nothing is resolving', async () => {
    const host = await render({ inFlight: false, held: null, resolving: null });
    expect(host.querySelector('[aria-label="Epic conflict resolution"]')).toBeNull();
    expect(host.textContent).not.toContain('Resolving conflict');
  });

  it('shows both the notice and the escalation when resolving and held', async () => {
    const host = await render({ inFlight: false, held: 'verification failed', resolving: SENTENCE });
    expect(host.querySelector('[aria-label="Epic conflict resolution"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="Epic escalation actions"]')).not.toBeNull();
  });
});
