import type { TrackerRef } from '../tracker/adapter.js';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { AsyncDbHandle } from '../db/async.js';
import { epicMergeEvents, type EpicMergeEventRow } from '../db/schema.js';
import type { MergeStepEvent } from '../execution/merge-policy.js';

export interface EpicStepRepo {
  repo?: string;
}

export type EpicBranchStep = EpicStepRepo &
  (
    | { step: 'branch-created'; branch: string; fromBranch: string; oid: string }
    | { step: 'branch-create-failed'; branch: string; fromBranch: string; error: string }
    | { step: 'branch-published'; branch: string; remote: string; oid: string }
    | { step: 'branch-unpublished'; branch: string; remote: string }
  );

export type EpicMergeStep = MergeStepEvent & EpicStepRepo;

/** An Epic Export attempt, recorded like a Task's `export` Fact. */
export type EpicExportStep =
  | { step: 'export-built'; disposition: string; name: string; bytes: number; partial: boolean }
  | { step: 'export-delivered'; destination: 'directory' | 's3'; file: string; retry: number }
  | { step: 'export-failed'; destination: 'directory' | 's3'; error: string; retry: number; nextRetryAt: string | null };

/** A resolver prompt archived while the Epic had no Attempt row to record it on (archived under `attempt`). */
export interface EpicResolverPromptStep {
  step: 'resolver-prompt';
  kind: 'merge-conflict' | 'refresh';
  turn?: number;
  attempt: number;
  locator: string;
  promptIndex: number;
}

export type EpicTimelineStep = EpicMergeStep | EpicBranchStep | EpicExportStep | EpicResolverPromptStep;

export function isMergeStep(step: EpicTimelineStep): step is EpicMergeStep {
  return !step.step.startsWith('branch-') && !step.step.startsWith('export-') && step.step !== 'resolver-prompt';
}

type TimelineEntry = { step: EpicTimelineStep };

/** The latest merge, started in every repo before any of them is published: from its first `started` step on. */
export function currentIntegration<E extends TimelineEntry>(events: readonly E[]): E[] {
  let start = events.findLastIndex(({ step }) => step.step === 'started');
  if (start === -1) return [...events];
  const seen = new Set<string | undefined>();
  for (let index = start; index >= 0; index--) {
    const { step } = events[index]!;
    if (!isMergeStep(step)) continue;
    if (step.step === 'merged' || step.step === 'escalated' || step.step === 'retired') break;
    if (step.step !== 'started') continue;
    if (seen.has(step.repo)) break;
    seen.add(step.repo);
    start = index;
  }
  return events.slice(start);
}

/** Each repo's newest merge commit since its Epic branch was last cut, so an earlier life of the branch never counts. */
export function mergeOidByRepo(events: readonly TimelineEntry[], homeRepo: string): Map<string, string> {
  const merged = new Map<string, string>();
  for (const { step } of events) {
    if (step.step === 'branch-created') merged.delete(step.repo ?? homeRepo);
    if (step.step === 'merged') merged.set(step.repo ?? homeRepo, step.mergeOid);
  }
  return merged;
}

export interface PersistedEpicMergeEvent {
  seq: number;
  ts: number;
  step: EpicTimelineStep;
}

function deserialize(row: EpicMergeEventRow): PersistedEpicMergeEvent {
  return { seq: row.seq, ts: row.ts, step: JSON.parse(row.payload) as EpicTimelineStep };
}

/** The persisted, append-only step log of an Epic's integration-branch and
 * merge activity, for merge visibility. */
export class EpicMergeEventStore {
  constructor(private readonly db: AsyncDbHandle) {}

  /** Append one step, assigning the next monotonic `seq` (1-based). */
  append(workspaceId: number, epicRef: TrackerRef, step: EpicTimelineStep): Promise<PersistedEpicMergeEvent> {
    return this.db.write(async (db) => {
      const seq =
        ((
          await db
            .select({ n: sql<number>`coalesce(max(${epicMergeEvents.seq}), 0)` })
            .from(epicMergeEvents)
            .where(and(eq(epicMergeEvents.workspaceId, workspaceId), eq(epicMergeEvents.epicRef, epicRef)))
            .get()
        )?.n ?? 0) + 1;
      const row = await db
        .insert(epicMergeEvents)
        .values({ workspaceId, epicRef, seq, ts: Date.now(), payload: JSON.stringify(step) })
        .returning()
        .get();
      return deserialize(row);
    });
  }

  /** One Epic's steps in `seq` order. */
  async list(workspaceId: number, epicRef: TrackerRef): Promise<PersistedEpicMergeEvent[]> {
    const rows = await this.db.read((db) =>
      db
        .select()
        .from(epicMergeEvents)
        .where(and(eq(epicMergeEvents.workspaceId, workspaceId), eq(epicMergeEvents.epicRef, epicRef)))
        .orderBy(asc(epicMergeEvents.seq))
        .all(),
    );
    return rows.map(deserialize);
  }
}
