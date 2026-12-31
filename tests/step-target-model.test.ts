import { describe, expect, it } from 'vitest';
import { checkpointViews, podStateView, stepTarget, targetSourceLabel } from '../web/src/step-target-model.js';
import type { StepCheckpoint } from '../web/src/types.js';

const out = (checkpoint?: StepCheckpoint) => ({ outputs: { stdout: '', exitCode: 0, ...(checkpoint ? { checkpoint } : {}) } });

describe('step target model', () => {
  it('shows no chip without an execution, local without a checkpoint, the target with one', () => {
    expect(stepTarget(out(), null)).toBeNull();
    expect(stepTarget(out(), { target: 'k8s-prod' })).toEqual({ kind: 'local' });
    expect(stepTarget(out({ branch: 'b', sha: null, forced: false }), { target: 'k8s-prod' })).toEqual({ kind: 'k8s', name: 'k8s-prod' });
  });

  it('shortens the sha and flags no-change and forced checkpoints', () => {
    expect(checkpointViews(out())).toEqual([]);
    expect(checkpointViews(out({ branch: 'b', sha: '7be03d1aa0', forced: false, unchanged: false }))).toMatchObject([{ sha: '7be03d1', noChanges: false }]);
    expect(checkpointViews(out({ branch: 'b', sha: null, forced: false, unchanged: true }))).toMatchObject([{ sha: null, noChanges: true }]);
    expect(checkpointViews(out({ branch: 'b', sha: 'a41c9e2ff', forced: true, unchanged: false }))).toMatchObject([{ forced: true, noChanges: false }]);
  });

  it('maps pod states and sources', () => {
    expect(podStateView('pending').tone).toBe('working');
    expect(podStateView('deleted')).toEqual({ label: 'Pod deleted', tone: 'off' });
    expect(podStateView('lost').tone).toBe('lost');
    expect(targetSourceLabel('step')).toBe('from step ');
  });
});

describe('checkpoint file count', () => {
  it('carries the file count when the engine reports one', () => {
    const [view] = checkpointViews({ outputs: { stdout: '', exitCode: 0, checkpoint: { branch: 'b', sha: '7be03d1aa0', forced: false, unchanged: false, files: 6 } } });
    expect(view).toMatchObject({ files: 6 });
    expect(checkpointViews({ outputs: { stdout: '', exitCode: 0, checkpoint: { branch: 'b', sha: null, forced: false } } })).toMatchObject([{ files: null }]);
  });
});

describe('checkpoint views', () => {
  it('lists one pushed view per Child Repo beneath the Home Repo', () => {
    const views = checkpointViews(
      out({ branch: 'b', sha: 'aaaaaaa1', forced: false, unchanged: false, childRepos: [{ path: 'packages/shared', sha: '7be03d1aa0', forced: false, files: 2 }] }),
    );
    expect(views).toEqual([
      { status: 'pushed', branch: 'b', repoPath: null, sha: 'aaaaaaa', forced: false, noChanges: false, files: null },
      { status: 'pushed', branch: 'b', repoPath: 'packages/shared', sha: '7be03d1', forced: false, noChanges: false, files: 2 },
    ]);
  });

  it('reports a failed push with its error, for Home and Child Repos', () => {
    const views = checkpointViews(out({ branch: 'b', sha: null, forced: false, unchanged: false, error: 'denied', childRepos: [{ path: 'lib', sha: null, forced: false, error: 'rejected' }] }));
    expect(views).toEqual([
      { status: 'failed', branch: 'b', repoPath: null, error: 'denied' },
      { status: 'failed', branch: 'b', repoPath: 'lib', error: 'rejected' },
    ]);
  });
});
