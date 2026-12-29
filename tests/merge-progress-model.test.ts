import { describe, expect, it } from 'vitest';
import { mergeStepRows, repoDetail } from '../web/src/merge-progress-model.js';

describe('mergeStepRows', () => {
  it('labels a skipped post-merge check honestly rather than as a pass', () => {
    const rows = mergeStepRows([{ step: 'post-check-skipped', mergeOid: 'abc1234def' }]);
    expect(rows[0]).toMatchObject({ label: 'Post-merge check skipped', detail: 'no commands configured', tone: 'neutral' });
  });

  it('exposes conflict paths as the expandable log and shorts the merge oid', () => {
    const rows = mergeStepRows([
      { step: 'conflict', paths: ['src/a.ts', 'src/b.ts'] },
      { step: 'merged', mergeOid: 'abcdef1234567' },
    ]);
    expect(rows[0]).toMatchObject({ label: 'Conflicts in 2 files', log: 'src/a.ts\nsrc/b.ts', tone: 'awaiting' });
    expect(rows[1]).toMatchObject({ label: 'Merged', detail: 'abcdef1', tone: 'passed' });
  });

  it('surfaces the revert oid and marks the row failed', () => {
    const rows = mergeStepRows([{ step: 'reverted', mergeOid: 'aaaaaaa1111', revertOid: 'bbbbbbb2222' }]);
    expect(rows[0]).toMatchObject({ label: 'Reverted to keep base green', detail: 'bbbbbbb', tone: 'failed' });
    expect(rows[0]!.log).toContain('reverted as bbbbbbb');
  });

  it('records the retired integration branch in the timeline', () => {
    const rows = mergeStepRows([{ step: 'retired', branch: 'epic/42', baseBranch: 'develop' }]);
    expect(rows[0]).toMatchObject({ label: 'Integration branch retired', detail: 'epic/42', tone: 'passed' });
  });

  it('records an in-place completion, detailed with the base branch', () => {
    const rows = mergeStepRows([{ step: 'completed-in-place', baseBranch: 'develop' }]);
    expect(rows[0]).toMatchObject({ label: 'Completed in place', detail: 'develop', log: null, tone: 'passed' });
  });

  it('notes a leftover Integration branch left untouched', () => {
    const rows = mergeStepRows([{ step: 'completed-in-place', baseBranch: 'develop', leftBranch: 'epic/42' }]);
    expect(rows[0]).toMatchObject({ label: 'Completed in place', detail: 'develop', log: 'epic/42 left untouched; Harmonic no longer uses it', tone: 'passed' });
  });

  it('shows a reconciled base advance as a passed step with the base movement short hashes', () => {
    const rows = mergeStepRows([{ step: 'reconciled', fromBase: 'a1b2c3d4e5f6', toBase: 'b2c3d4e5f6a1', mergeOid: '7a1b2c3d4e5f60718293' }]);
    expect(rows[0]).toMatchObject({ label: 'Reconciled onto moved base', detail: 'a1b2c3d → b2c3d4e', tone: 'passed' });
    expect(rows[0]!.log).toContain('7a1b2c3');
  });

  it('shows a reconcile conflict as a running rebuild with the conflicting paths as the log', () => {
    const rows = mergeStepRows([{ step: 'rebuilding', fromBase: 'a1b2c3d4e5f6', toBase: 'c3d4e5f6a1b2', paths: ['src/a.ts', 'src/b.ts'] }]);
    expect(rows[0]).toMatchObject({ label: 'Rebuilding on moved base', detail: '2 conflicting files', log: 'src/a.ts\nsrc/b.ts', tone: 'running' });
  });

  it('names the repo on a multi-repo row and drops post-check-skipped noise', () => {
    const rows = mergeStepRows([
      { step: 'started', baseBranch: 'develop', taskBranch: 'epic/42', repo: '.' },
      { step: 'post-check-skipped', mergeOid: 'abc1234def', repo: 'services/api' },
      { step: 'merged', mergeOid: 'abc1234def', repo: 'services/api' },
    ]);
    expect(rows.map((r) => [r.label, r.repo])).toEqual([['Merge started', 'Home Repo'], ['Merged', 'services/api']]);
    expect(repoDetail(rows[1]!.repo, rows[1]!.detail)).toBe('services/api · abc1234');
  });

  it('leaves a row without a repo unchanged', () => {
    const [row] = mergeStepRows([{ step: 'post-check-skipped', mergeOid: 'abc1234def' }]);
    expect(row).not.toHaveProperty('repo');
    expect(repoDetail(undefined, 'x')).toBe('x');
  });
});
