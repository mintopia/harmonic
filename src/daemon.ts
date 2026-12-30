import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from './logger.js';

/** What `harmonic start` records so status/stop can find the server later. */
export interface DaemonInfo {
  pid: number;
  port: number;
  host: string;
  startedAt: number;
}

export const pidFilePath = (dataDir: string): string => join(dataDir, 'harmonic.pid');
export const logFilePath = (dataDir: string): string => join(dataDir, 'harmonic.log');

export function writeDaemon(dataDir: string, info: DaemonInfo): void {
  writeFileSync(pidFilePath(dataDir), JSON.stringify(info));
}

function readDaemon(dataDir: string): DaemonInfo | null {
  try {
    return JSON.parse(readFileSync(pidFilePath(dataDir), 'utf8')) as DaemonInfo;
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT') logger.warn('daemon: unreadable pidfile, treating as not running', { dataDir, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A stale pidfile (process gone) counts as stopped. */
export function daemonStatus(dataDir: string): { running: boolean; info: DaemonInfo | null } {
  const info = readDaemon(dataDir);
  if (!info) return { running: false, info: null };
  return { running: isAlive(info.pid), info };
}

/** Puts `source` at `target` whole, or returns false when `target` already exists. */
function linkIfAbsent(source: string, target: string): boolean {
  try {
    linkSync(source, target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

type LockState = { kind: 'absent' } | { kind: 'stale' } | { kind: 'held'; holder: DaemonInfo };

function inspectLock(file: string): LockState {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    throw err;
  }
  try {
    const holder = JSON.parse(text) as DaemonInfo;
    return holder.pid !== process.pid && isAlive(holder.pid) ? { kind: 'held', holder } : { kind: 'stale' };
  } catch {
    logger.warn('daemon: unreadable pidfile, treating as stale', { path: file });
    return { kind: 'stale' };
  }
}

const RECLAIM_POLL_MS = 5;
const RECLAIM_ATTEMPTS = 400;

/** Claim the data-dir lock; returns the live holder's info if another running process owns the pidfile, else null. A dead or self-owned lock is reclaimed. */
export function acquireLock(dataDir: string, self: { port: number; host: string }): DaemonInfo | null {
  mkdirSync(dataDir, { recursive: true });
  const path = pidFilePath(dataDir);
  const guard = `${path}.reclaim`;
  const info: DaemonInfo = { pid: process.pid, port: self.port, host: self.host, startedAt: Date.now() };
  // Written in full before it is linked into place: a claimant that saw a half-written pidfile would take it for stale and delete it.
  const claim = `${path}.${process.pid}.claim`;
  writeFileSync(claim, JSON.stringify(info));
  try {
    for (let attempt = 0; attempt < RECLAIM_ATTEMPTS; attempt++) {
      if (linkIfAbsent(claim, path)) return null;
      const lock = inspectLock(path);
      if (lock.kind === 'held') return lock.holder;
      if (lock.kind === 'absent') continue;
      // Only the guard's owner may delete a pidfile, so a claimant acting on an old read cannot delete a new owner's.
      if (linkIfAbsent(claim, guard)) {
        try {
          if (inspectLock(path).kind === 'stale') rmSync(path, { force: true });
        } finally {
          rmSync(guard, { force: true });
        }
        continue;
      }
      if (attempt === RECLAIM_ATTEMPTS / 2 && inspectLock(guard).kind === 'stale') rmSync(guard, { force: true });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RECLAIM_POLL_MS);
    }
  } finally {
    rmSync(claim, { force: true });
  }
  throw new Error(`could not claim ${path}: another process is holding ${guard}`);
}

export function releaseLock(dataDir: string): void {
  const info = readDaemon(dataDir);
  if (info?.pid === process.pid && existsSync(pidFilePath(dataDir))) rmSync(pidFilePath(dataDir));
}

/** SIGTERM the daemon and clear the pidfile. False when nothing was running. */
export async function stopDaemon(dataDir: string): Promise<boolean> {
  const { running, info } = daemonStatus(dataDir);
  if (!info) return false;
  if (running) {
    process.kill(info.pid, 'SIGTERM');
    // OTLP exporters default to a 30-second flush timeout; wait that out before the SIGKILL fallback.
    for (let i = 0; i < 400 && isAlive(info.pid); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (isAlive(info.pid)) process.kill(info.pid, 'SIGKILL');
  }
  if (existsSync(pidFilePath(dataDir))) rmSync(pidFilePath(dataDir));
  return running;
}
