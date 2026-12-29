import type { TrackerRef } from '../types.js';
import { epicLabel } from '../id-format.js';
import { createElement, useCallback, useState } from 'react';
import { api } from '../api.js';
import { mergeWorktrees, type UnsavedClone, type WorktreeInventoryEntry, type WorktreeState } from '../worktree-inventory-model.js';
import { subscribe } from '../ws.js';
import { btnGhost, btnPrimary, btnQuiet, btnQuietDestructive, chip, panelTitle, tableHead, tableHeadRow, tableShell } from '../ui.js';
import { useLiveEffect } from '../useLiveEffect.js';
import { Modal } from './Modal.js';

const GRID = 'grid grid-cols-[6rem_minmax(7.5rem,1.2fr)_minmax(9rem,1.7fr)_6rem_7rem_5rem_minmax(7.5rem,auto)] gap-x-3 px-4';
const MIN_W = 'min-w-[52rem]';
const PAGE_SIZE = 100;
const STATE_STYLE: Record<WorktreeState, string> = {
  Active: 'bg-ready-tint text-ready', Stale: 'bg-merged-tint text-merged', Dirty: 'bg-running-tint text-running',
  Unreadable: 'bg-fail-tint text-fail', Orphan: 'bg-blocked-tint text-blocked', Missing: 'bg-raised text-muted',
};

export function sizeLabel(sizeBytes: number | null): string {
  if (sizeBytes === null) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = sizeBytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size >= 10 || unit === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

function worktreeName(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function subjectLabel(worktree: WorktreeInventoryEntry): string {
  if (!worktree.subject) return 'Unassigned';
  return worktree.subject.kind === 'task' ? `Task ${worktree.subject.taskId}: ${worktree.subject.title}` : `${epicLabel(worktree.subject.epicRef)}: ${worktree.subject.title}`;
}

/** What a forced cleanup would discard. */
interface UnsavedWork {
  files: string[];
  clones: UnsavedClone[];
}

function changesCell(worktree: WorktreeInventoryEntry) {
  if (worktree.state === 'Missing') return createElement('span', { className: 'text-small text-running' }, 'recreating');
  if (worktree.changeCount !== null && worktree.changeCount > 0) return createElement('span', { className: 'text-small text-fail' }, `${worktree.changeCount} uncommitted`);
  if (worktree.unsavedClones.length > 0) return createElement('span', { className: 'text-small text-fail' }, 'Unsaved clone');
  if (worktree.changeCount === 0) return createElement('span', { className: 'text-small text-muted' }, 'Clean');
  return createElement('span', { className: 'text-small text-faint' }, '—');
}

function WorktreeRow({ worktree, busy, onOpenTask, onOpenEpic, onClean, onForceCleanup }: {
  worktree: WorktreeInventoryEntry; busy: boolean; onOpenTask?: (taskId: number) => void; onOpenEpic?: (epicRef: TrackerRef) => void;
  onClean: (worktree: WorktreeInventoryEntry) => void; onForceCleanup: (worktree: WorktreeInventoryEntry) => void;
}) {
  const subject = worktree.subject;
  const open = subject?.kind === 'task' ? () => onOpenTask?.(subject.taskId) : subject?.kind === 'epic' ? () => onOpenEpic?.(subject.epicRef) : undefined;
  const retired = worktree.state === 'Stale' || worktree.state === 'Orphan';
  const holdsUnsavedWork = worktree.dirty === true || worktree.unsavedClones.length > 0;
  const forceable = worktree.state === 'Dirty' || (holdsUnsavedWork && retired);
  return createElement('div', { role: 'row', className: `${GRID} ${MIN_W} items-center border-t border-hairline py-3` },
    createElement('div', { role: 'cell', className: 'min-w-0 truncate font-data text-small text-ink', title: worktree.path }, worktreeName(worktree.path)),
    createElement('div', { role: 'cell', className: 'min-w-0 truncate font-data text-small text-tool', title: worktree.branch ?? undefined }, worktree.branch ?? 'Detached'),
    createElement('div', { role: 'cell', className: 'min-w-0 truncate text-small text-muted', title: subjectLabel(worktree) }, subjectLabel(worktree)),
    createElement('div', { role: 'cell' }, createElement('span', { className: `${chip} ${STATE_STYLE[worktree.state]}` }, worktree.state)),
    createElement('div', { role: 'cell', className: 'min-w-0 truncate' }, changesCell(worktree)),
    createElement('div', { role: 'cell', className: 'tabular-nums text-small text-muted' }, sizeLabel(worktree.sizeBytes)),
    createElement('div', { role: 'cell', className: 'flex flex-wrap justify-end gap-x-3 gap-y-1' },
      open && createElement('button', { type: 'button', className: btnQuiet, onClick: open }, 'Open'),
      retired && !holdsUnsavedWork && createElement('button', { type: 'button', className: btnQuiet, disabled: busy, onClick: () => onClean(worktree) }, busy ? 'Cleaning…' : 'Clean now'),
      forceable && createElement('button', { type: 'button', className: btnQuietDestructive, disabled: busy, onClick: () => onForceCleanup(worktree) }, 'Force cleanup'),
    ),
    worktree.unsavedClones.length > 0 && createElement('div', { role: 'cell', 'aria-colspan': 7, className: 'col-span-full mt-2 text-small text-muted' },
      retired ? 'Kept because a clone inside it holds unsaved work: ' : 'A clone inside it holds unsaved work: ',
      worktree.unsavedClones.map((clone, index) => createElement('span', { key: clone.path }, index > 0 && ', ', createElement('span', { className: 'font-data text-ink' }, clone.path), ` (${clone.reason})`)),
    ),
  );
}

export function WorktreesTable({ worktrees, busyId, onOpenTask, onOpenEpic, onClean, onForceCleanup }: {
  worktrees: WorktreeInventoryEntry[]; busyId: string | null; onOpenTask?: (taskId: number) => void; onOpenEpic?: (epicRef: TrackerRef) => void;
  onClean: (worktree: WorktreeInventoryEntry) => void; onForceCleanup: (worktree: WorktreeInventoryEntry) => void;
}) {
  return createElement('div', { role: 'table', 'aria-label': 'Worktrees', className: tableShell },
    createElement('div', { 'aria-hidden': true, className: `${MIN_W} flex items-center justify-between gap-3 border-b border-hairline px-4 py-3` },
      createElement('span', { className: tableHead }, 'Worktree inventory'),
      createElement('span', { className: 'font-data text-small text-faint' }, 'git worktree list ⋈ database'),
    ),
    createElement('div', { role: 'rowgroup' }, createElement('div', { role: 'row', className: `${GRID} ${MIN_W} ${tableHeadRow}` }, ...['Worktree', 'Branch', 'Subject', 'State', 'Changes', 'Size', 'Actions'].map((label) => createElement('span', { key: label, role: 'columnheader' }, label)))),
    createElement('div', { role: 'rowgroup', className: MIN_W }, worktrees.map((worktree) => createElement(WorktreeRow, { key: worktree.id, worktree, busy: busyId === worktree.id, onOpenTask, onOpenEpic, onClean, onForceCleanup }))),
  );
}

function discardList(title: string, items: string[]) {
  return createElement('div', { className: 'mt-4' },
    createElement('h3', { className: 'text-small font-medium text-ink' }, title),
    createElement('ul', { className: 'mt-2 max-h-56 overflow-auto rounded-md bg-sunken p-3 font-data text-small text-ink' }, items.map((item) => createElement('li', { key: item }, item))),
  );
}

export function CleanupDialog({ worktree, unsaved, error, busy, onClose, onConfirm }: {
  worktree: WorktreeInventoryEntry; unsaved: UnsavedWork | null; error: string | null; busy: boolean; onClose: () => void; onConfirm: () => void;
}) {
  const content = createElement('div', { className: 'p-5' },
    createElement('h2', { className: `${panelTitle} pr-8` }, 'Force cleanup worktree'),
    createElement('p', { className: 'mt-3 text-small text-muted' }, 'This removes ', createElement('span', { className: 'font-data text-ink' }, worktree.branch ?? worktree.path), ' and permanently discards the work below.'),
    unsaved && unsaved.clones.length > 0 && discardList('Clones with unsaved work', unsaved.clones.map((clone) => `${clone.path}: ${clone.reason}`)),
    unsaved && unsaved.files.length > 0 && discardList('Uncommitted files', unsaved.files),
    error && createElement('p', { role: 'alert', className: 'mt-3 text-small text-fail' }, error),
    createElement('div', { className: 'mt-5 flex justify-end gap-3' },
      createElement('button', { type: 'button', className: btnGhost, disabled: busy, onClick: onClose }, 'Cancel'),
      createElement('button', { type: 'button', className: btnPrimary, disabled: busy || unsaved === null, onClick: onConfirm }, busy ? 'Cleaning…' : 'Force cleanup'),
    ),
  );
  return createElement(Modal, { label: 'Force cleanup worktree', onClose }, content);
}

export interface WorktreeInventory {
  worktrees: WorktreeInventoryEntry[] | null;
  reconciledAt: number | null;
  busyId: string | null;
  reconciling: boolean;
  error: string | null;
  confirmation: { worktree: WorktreeInventoryEntry; unsaved: UnsavedWork | null } | null;
  clean: (worktree: WorktreeInventoryEntry) => Promise<void>;
  forceCleanup: (worktree: WorktreeInventoryEntry) => Promise<void>;
  reconcile: () => Promise<void>;
  confirmCleanup: () => Promise<void>;
  dismissConfirmation: () => void;
}

export function useWorktreeInventory(workspaceId: number | null): WorktreeInventory {
  const [worktrees, setWorktrees] = useState<WorktreeInventoryEntry[] | null>(null);
  const [reconciledAt, setReconciledAt] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reconciling, setReconciling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<{ worktree: WorktreeInventoryEntry; unsaved: UnsavedWork | null } | null>(null);
  const load = useCallback(async () => {
    const all: WorktreeInventoryEntry[] = [];
    let reconciled: number | null = null;
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const page = await api.worktrees({ workspaceId: workspaceId ?? undefined, limit: PAGE_SIZE, offset });
      all.push(...page.worktrees);
      reconciled = page.reconciledAt;
      if (page.worktrees.length === 0 || all.length >= page.total) return { worktrees: all, reconciledAt: reconciled };
    }
  }, [workspaceId]);
  const apply = useCallback(async () => { const snapshot = await load(); setWorktrees(snapshot.worktrees); setReconciledAt(snapshot.reconciledAt); }, [load]);
  useLiveEffect((live) => {
    setWorktrees(null);
    let snapshotLoaded = false;
    let pending: WorktreeInventoryEntry[][] = [];
    const install = (snapshot: { worktrees: WorktreeInventoryEntry[]; reconciledAt: number | null }) => { if (live()) { snapshotLoaded = true; setWorktrees(pending.reduce(mergeWorktrees, snapshot.worktrees)); setReconciledAt(snapshot.reconciledAt); } };
    const refresh = () => { snapshotLoaded = false; pending = []; load().then(install).catch(() => install({ worktrees: [], reconciledAt: null })); };
    const scoped = (entries: WorktreeInventoryEntry[]) => workspaceId === null ? entries : entries.filter((entry) => entry.workspaceId === workspaceId);
    const unsubscribe = subscribe((message) => { if (message.type === 'worktrees') { const entries = scoped(message.worktrees); if (snapshotLoaded) setWorktrees((current) => mergeWorktrees(current ?? [], entries)); else pending.push(entries); } }, refresh);
    refresh();
    return unsubscribe;
  }, [load, workspaceId]);
  const remove = async (worktree: WorktreeInventoryEntry, discardClones: boolean) => {
    setBusyId(worktree.id); setError(null);
    try { await api.cleanupWorktree(worktree.id, { workspaceId: workspaceId ?? undefined, discardClones }); await apply(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusyId(null); }
  };
  const clean = (worktree: WorktreeInventoryEntry) => remove(worktree, false);
  const forceCleanup = async (worktree: WorktreeInventoryEntry) => {
    setBusyId(worktree.id); setError(null);
    try { const unsaved = await api.dirtyWorktreeFiles(worktree.id, workspaceId ?? undefined); setConfirmation({ worktree, unsaved }); } catch (reason) { setConfirmation({ worktree, unsaved: null }); setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusyId(null); }
  };
  const reconcile = async () => {
    setReconciling(true); setError(null);
    try { await api.reconcileWorktrees(workspaceId ?? undefined); await apply(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setReconciling(false); }
  };
  const confirmCleanup = async () => {
    if (!confirmation) return;
    await remove(confirmation.worktree, true);
    setConfirmation(null);
  };
  const dismissConfirmation = () => { setConfirmation(null); setError(null); };
  return { worktrees, reconciledAt, busyId, reconciling, error, confirmation, clean, forceCleanup, reconcile, confirmCleanup, dismissConfirmation };
}
