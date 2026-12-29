import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repoKey } from '../src/domain/work-context-key.js';

describe('repoKey', () => {
  it('is the same for a trailing slash, "." and duplicate slashes on one real directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harmonic-wck-'));
    try {
      const real = realpathSync(dir);
      for (const spelling of [dir, `${dir}/`, `${dir}/.`, dir.replace(/\//g, '//')]) expect(repoKey(spelling)).toBe(real);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
