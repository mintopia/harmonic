import { Git } from './git.js';
import { buildMerge, publishMerge, type MergeBuildDeps, type MergePolicyOutcome } from './merge-policy.js';

export interface RemoteMergeInput {
  repoDir: string;
  remote: string;
  baseBranch: string;
  taskBranch: string;
}

export async function mergeRemoteTicketBranch({ repoDir, remote, baseBranch, taskBranch }: RemoteMergeInput): Promise<MergePolicyOutcome> {
  const deps: MergeBuildDeps = { resolveConflictTurn: async () => {}, runPostMergeCheck: async () => ({ pass: true, output: '' }) };
  await Git.fetchRemoteBranch(repoDir, remote, taskBranch);
  const built = await buildMerge({ baseDir: repoDir, baseBranch, taskBranch, remote, conflictResolveTurns: 0, postMergeCheck: false }, deps);
  return built.kind === 'built' ? publishMerge(built.merge, deps) : { kind: 'escalated', reason: built.reason, message: built.message };
}
