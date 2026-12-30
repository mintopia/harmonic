import { describe, expect, it } from 'vitest';
import { driveFields, skillFor } from '../src/execution/prompt-template.js';
import { baselineConfig } from '../src/config.js';
import type { TaskRow } from '../src/db/schema.js';
import { trackerRef } from '../src/tracker/adapter.js';

const task = (over: Partial<TaskRow> & { epicKind?: string | null }): TaskRow & { epicKind?: string | null } =>
  ({ id: 1, prompt: 'Title\n\nBody', harness: 'claude', wayfinderType: 'task', trackerRef: 42, mapRef: null, ...over }) as TaskRow & {
    epicKind?: string | null;
  };

describe('baseline drive prompt', () => {
  it('puts the ticket ref on the skill invocation line, so the harness gets it as an argument', () => {
    expect(baselineConfig().drive.prompt.startsWith('{skill} {ref}')).toBe(true);
  });
});

describe('skillFor', () => {
  it('routes a Map-Epic child to the wayfinder skill, taking precedence over wayfinderType', () => {
    expect(skillFor({ wayfinderType: null, harness: 'claude', epicKind: 'map' })).toBe('/wayfinder');
    expect(skillFor({ wayfinderType: null, harness: 'codex', epicKind: 'map' })).toBe('$wayfinder');
    expect(skillFor({ wayfinderType: null, harness: 'claude', epicKind: 'spec' })).toBe('/implement');
    expect(skillFor({ wayfinderType: 'research', harness: 'claude', epicKind: 'map' })).toBe('/wayfinder');
  });
});

describe('driveFields', () => {
  it('sources the five tokens from the task and the url resolver', () => {
    const fields = driveFields(task({ id: 7, prompt: 'Fix it\n\nDetails', trackerRef: trackerRef(7) }), () => 'http://tracker/7');
    expect(fields).toEqual({ taskId: '7', skill: '/implement', ref: '7', url: 'http://tracker/7', title: 'Fix it', description: 'Details' });
  });
  it('falls back to empty ref/url when absent', () => {
    const fields = driveFields(task({ trackerRef: null }), () => null);
    expect(fields.ref).toBe('');
    expect(fields.url).toBe('');
  });
  it('points a Map-Epic child at the map ref/url, not its own ticket', () => {
    const child = task({ id: 5, trackerRef: trackerRef(7), mapRef: trackerRef(100), epicKind: 'map', prompt: 'Chart it\n\nwhy' });
    const fields = driveFields(child, (t) => `http://tracker/${t.trackerRef}`);
    expect(fields).toEqual({ taskId: '5', skill: '/wayfinder', ref: '100', url: 'http://tracker/100', title: 'Chart it', description: 'why' });
  });
});
