// @vitest-environment jsdom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EpicTimeline } from '../web/src/components/EpicTimeline.js';
import { LifecycleTimeline } from '../web/src/components/ticket/LifecycleTimeline.js';
import { epicTimelineRows } from '../web/src/epic-timeline-model.js';
import type { Epic } from '../web/src/epic-model.js';
import type { TicketTimelineEvent } from '../web/src/types.js';

const TASK_TIMELINE_EVENTS = [
  { attemptId: 1, ts: 2_000, kind: 'attempt-started', data: { attempt: 1 } },
] satisfies TicketTimelineEvent[];

function epic(): Epic {
  return {
    ref: '701',
    title: 'Timeline',
    kind: 'spec',
    state: 'integrated',
    description: '',
    createdAt: 1_000,
    updatedAt: null,
    baseBranch: 'develop',
    dependsOn: [],
    members: [],
    ready: [],
    integration: { branch: 'epic/701', exists: false, tip: 'abcdef123' },
    verification: { status: 'pass', configured: true },
    integrate: { inFlight: false, held: null, resolving: null },
    mergeSteps: [
      { step: 'started', baseBranch: 'develop', taskBranch: 'epic/701' },
      { step: 'merged', mergeOid: 'abcdef123' },
      { step: 'retired', branch: 'epic/701', baseBranch: 'develop' },
    ],
    timelineEvents: [
      { seq: 2, at: 3_000, step: { step: 'merged', mergeOid: 'abcdef123' } },
      { seq: 1, at: 2_000, step: { step: 'started', baseBranch: 'develop', taskBranch: 'epic/701' } },
      { seq: 3, at: 4_000, step: { step: 'retired', branch: 'epic/701', baseBranch: 'develop' } },
    ],
    foldedCount: 0,
    memberCount: 0,
    inPlace: false,
  };
}

describe('EpicTimeline', () => {
  it('names the repo on multi-repo rows and branch steps, dropping post-check-skipped', () => {
    const e = epic();
    e.timelineEvents = [
      { seq: 1, at: 1_500, step: { step: 'branch-created', branch: 'epic/701', fromBranch: 'develop', oid: 'abcdef123', repo: 'services/api' } },
      { seq: 2, at: 2_000, step: { step: 'post-check-skipped', mergeOid: 'abcdef123', repo: '.' } },
      { seq: 3, at: 3_000, step: { step: 'merged', mergeOid: 'abcdef123', repo: '.' } },
      { seq: 4, at: 4_000, step: { step: 'retired', branch: 'epic/701', baseBranch: 'develop', repo: 'services/api' } },
    ];
    const rows = epicTimelineRows(e);
    expect(rows.map((r) => r.label)).toEqual(['Epic created', 'Created integration branch epic/701 from develop', 'Merged', 'Integration branch retired']);
    expect(rows.slice(1).map((r) => r.detail)).toEqual(['services/api · abcdef1', 'Home Repo · abcdef1', 'services/api · epic/701']);
  });

  it('orders lifecycle, integration, and retirement events chronologically', () => {
    expect(epicTimelineRows(epic()).map((row) => row.label)).toEqual([
      'Epic created',
      'Merge started',
      'Merged',
      'Integration branch retired',
    ]);
  });

  it('renders the epic events as a task-detail-style chronological timeline', () => {
    const html = renderToStaticMarkup(createElement(EpicTimeline, { epic: epic(), workspaceId: 1 }));
    const taskHtml = renderToStaticMarkup(createElement(LifecycleTimeline, { events: TASK_TIMELINE_EVENTS, following: false, onToggleFollow: () => {} }));

    expect(html).toContain('aria-label="Chronological epic timeline"');
    for (const layoutClass of ['py-5', 'mb-4 text-title font-semibold text-ink', 'flex items-baseline gap-2.5', 'grid-cols-[64px_minmax(0,1fr)]', 'border-l border-hairline', 'ring-4 ring-surface']) {
      expect(html).toContain(layoutClass);
      expect(taskHtml).toContain(layoutClass);
    }
    expect(html.indexOf('Epic created')).toBeLessThan(html.indexOf('Merge started'));
    expect(html.indexOf('Merge started')).toBeLessThan(html.indexOf('Merged'));
    expect(html.indexOf('Merged')).toBeLessThan(html.indexOf('Integration branch retired'));
  });

  it('renders a "Completed in place" row for an in-place Epic, detailed with the base branch', () => {
    const rows = epicTimelineRows({
      ...epic(),
      inPlace: true,
      timelineEvents: [{ seq: 1, at: 2_000, step: { step: 'completed-in-place', baseBranch: 'develop' } }],
    });
    expect(rows.map((row) => row.label)).toEqual(['Epic created', 'Completed in place']);
    expect(rows[1]).toMatchObject({ detail: 'develop', tone: 'passed' });
  });

  it('renders integration-branch cut rows, success and failure, tagged INTEGRATION', () => {
    const rows = epicTimelineRows({
      ...epic(),
      timelineEvents: [
        { seq: 1, at: 1_500, step: { step: 'branch-created', branch: 'epic/701', fromBranch: 'develop', oid: 'abcdef1234567' } },
        { seq: 2, at: 1_800, step: { step: 'branch-create-failed', branch: 'epic/701', fromBranch: 'develop', error: 'ref exists' } },
      ],
    });

    expect(rows.slice(1).map((row) => [row.label, row.detail, row.tone, row.tag])).toEqual([
      ['Created integration branch epic/701 from develop', 'abcdef1', 'passed', 'INTEGRATION'],
      ['Integration branch epic/701 could not be created', 'ref exists', 'failed', 'INTEGRATION'],
    ]);
  });

  it('renders integration-branch publish and unpublish rows, naming the Child Repo', () => {
    const rows = epicTimelineRows({
      ...epic(),
      timelineEvents: [
        { seq: 1, at: 1_500, step: { step: 'branch-published', branch: 'epic/701', remote: 'origin', oid: 'abcdef1234567' } },
        { seq: 2, at: 1_800, step: { step: 'branch-unpublished', branch: 'epic/701', remote: 'origin', repo: 'services/api' } },
      ],
    });

    expect(rows.slice(1).map((row) => [row.label, row.detail, row.tone, row.tag])).toEqual([
      ['epic/701 published to origin', 'abcdef1', 'passed', 'INTEGRATION'],
      ['epic/701 deleted from origin', 'services/api', 'passed', 'INTEGRATION'],
    ]);
  });

  it('renders Export built, delivered and failed rows tagged EXPORT', () => {
    const rows = epicTimelineRows({
      ...epic(),
      timelineEvents: [
        { seq: 1, at: 1_500, step: { step: 'export-built', disposition: 'done', name: 'epic-701-done.tar.gz', bytes: 2048, partial: true } },
        { seq: 2, at: 1_600, step: { step: 'export-delivered', destination: 'directory', file: '/out/epic-701-done.tar.gz', retry: 0 } },
        { seq: 3, at: 1_700, step: { step: 'export-delivered', destination: 's3', file: 's3://b/epic.tar.gz', retry: 2 } },
        { seq: 4, at: 1_800, step: { step: 'export-failed', destination: 's3', error: 'AccessDenied', retry: 3, nextRetryAt: null } },
      ],
    });

    expect(rows.slice(1).map((row) => [row.label, row.detail, row.tone, row.tag])).toEqual([
      ['Export built', 'epic-701-done.tar.gz · 2.0 KB · partial', 'neutral', 'EXPORT'],
      ['Export delivered · Directory', '/out/epic-701-done.tar.gz', 'passed', 'EXPORT'],
      ['Export delivered · S3', 's3://b/epic.tar.gz', 'passed', 'EXPORT'],
      ['Export failed · S3', 'AccessDenied. Retry 3 of 3. Retries exhausted.', 'failed', 'EXPORT'],
    ]);
  });
});
