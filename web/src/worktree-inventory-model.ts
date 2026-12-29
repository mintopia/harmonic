import type { TrackerRef } from './types.js';
export type WorktreeState = 'Active' | 'Stale' | 'Dirty' | 'Unreadable' | 'Orphan' | 'Missing';

/** A clone inside a worktree whose work would be lost with it; `path` is relative to the worktree. */
export interface UnsavedClone {
  path: string;
  reason: string;
}

export interface WorktreeInventoryEntry {
  id: string;
  workspaceId: number;
  path: string;
  branch: string | null;
  subject: { kind: 'task'; taskId: number; title: string } | { kind: 'epic'; epicRef: TrackerRef; title: string } | null;
  sizeBytes: number | null;
  dirty: boolean | null;
  changeCount: number | null;
  unsavedClones: UnsavedClone[];
  state: WorktreeState;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isUnsavedClone(value: unknown): value is UnsavedClone {
  return isRecord(value) && typeof value.path === 'string' && typeof value.reason === 'string';
}

function isWorktree(value: unknown): value is WorktreeInventoryEntry {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.workspaceId !== 'number' || typeof value.path !== 'string') return false;
  if (value.branch !== null && typeof value.branch !== 'string') return false;
  if (value.sizeBytes !== null && typeof value.sizeBytes !== 'number') return false;
  if (value.dirty !== null && typeof value.dirty !== 'boolean') return false;
  if (value.changeCount !== null && typeof value.changeCount !== 'number') return false;
  if (!Array.isArray(value.unsavedClones) || !value.unsavedClones.every(isUnsavedClone)) return false;
  const subject = value.subject;
  if (subject !== null && (!isRecord(subject) || typeof subject.title !== 'string' ||
    (subject.kind !== 'task' && subject.kind !== 'epic') ||
    (subject.kind === 'task' && typeof subject.taskId !== 'number') ||
    (subject.kind === 'epic' && typeof subject.epicRef !== 'string'))) return false;
  return value.state === 'Active' || value.state === 'Stale' || value.state === 'Dirty' || value.state === 'Unreadable' || value.state === 'Orphan' || value.state === 'Missing';
}

export function isWorktreesSnapshot(value: unknown): value is { worktrees: WorktreeInventoryEntry[] } {
  return isRecord(value) && Array.isArray(value.worktrees) && value.worktrees.every(isWorktree);
}

export function mergeWorktrees(_previous: readonly WorktreeInventoryEntry[], next: readonly WorktreeInventoryEntry[]): WorktreeInventoryEntry[] {
  return [...next];
}
