import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Canonical identity for a base repository directory, stable across
 * trailing slashes, `.`/`..` segments, and symlinks — so two references to
 * the same physical checkout serialize on the same lock. Falls back to a
 * normalised absolute path when the directory can't be resolved (e.g. it
 * doesn't exist yet or isn't readable).
 */
export function repoKey(dir: string): string {
  try {
    return realpathSync(resolve(dir));
  } catch {
    // Documented fallback above: an unresolvable dir (not yet created, unreadable) still needs a stable key, so the normalised path stands in.
    return resolve(dir);
  }
}
