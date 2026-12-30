import { describe, it, expect } from 'vitest';
import { isForeignKeyViolation } from '../src/db/errors.js';

describe('isForeignKeyViolation', () => {
  it('detects a drizzle-wrapped FK violation via the cause chain', () => {
    const cause = Object.assign(new Error('FOREIGN KEY constraint failed'), {
      code: 'SQLITE_CONSTRAINT',
      extendedCode: 'SQLITE_CONSTRAINT_FOREIGNKEY',
    });
    const wrapped = Object.assign(new Error('Failed query: insert into "guardrail_events" ...'), { cause });
    expect(isForeignKeyViolation(wrapped)).toBe(true);
  });

  it('does not mistake a UNIQUE violation for an FK one', () => {
    const cause = Object.assign(new Error('UNIQUE constraint failed: guardrail_events.attempt_id, guardrail_events.seq'), {
      extendedCode: 'SQLITE_CONSTRAINT_UNIQUE',
    });
    expect(isForeignKeyViolation(Object.assign(new Error('Failed query'), { cause }))).toBe(false);
  });
});
