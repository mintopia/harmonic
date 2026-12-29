import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { trackerRef } from '../src/tracker/adapter.js';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openAsyncDb, type AsyncDbHandle } from '../src/db/async.js';
import { eq } from 'drizzle-orm';
import { tasks as tasksTable, workspaces } from '../src/db/schema.js';
import { TaskService } from '../src/domain/tasks.js';
import { readTranscriptLog } from '../src/execution/transcript-log.js';
import { TaskArchive } from '../src/archive/task-archive.js';
import { promptTurn } from '../src/execution/turn-completion.js';
import type { AcpDriver } from '../src/acp/driver.js';
import { baselineConfig } from '../src/config.js';
import { allWorkspaces, makeSettingsStore, seedWorkspace } from './helpers.js';
import type { SettingsStore } from '../src/server/settings-store.js';

const REF = { pass: 1, stepId: 'implement', stepRunId: 1 };

async function openDb(dir: string): Promise<{ db: AsyncDbHandle; tasks: TaskService; settings: SettingsStore }> {
  const db = await openAsyncDb(dir);
  await seedWorkspace(db);
  const settings = await makeSettingsStore(dir);
  return { db, tasks: new TaskService(db, () => baselineConfig(), allWorkspaces(db, settings)), settings };
}

describe('TaskArchive', () => {
  let dir: string;
  let db: AsyncDbHandle;
  let tasks: TaskService;

  const archiveFor = () =>
    new TaskArchive({
      dataDir: dir,
      ensureArchiveId: (id) => tasks.ensureArchiveId(id),
      workspaceName: async (id) => (await db.read((d) => d.select().from(workspaces).all())).find((w) => w.id === id)?.name ?? null,
    });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'harmonic-archive-'));
    ({ db, tasks } = await openDb(dir));
  });

  afterEach(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('assigns distinct UUID archive ids and fills a null one lazily', async () => {
    const a = await tasks.create({ prompt: 'one' });
    const b = await tasks.create({ prompt: 'two' });
    expect(a.archiveId).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.archiveId).not.toBe(b.archiveId);
    await db.write((d) => d.update(tasksTable).set({ archiveId: null }).where(eq(tasksTable.id, a.id)).run());
    const filled = await tasks.ensureArchiveId(a.id);
    expect(filled).toMatch(/^[0-9a-f-]{36}$/);
    expect(await tasks.ensureArchiveId(a.id)).toBe(filled);
  });

  it('creates the directory layout and an archive.json, idempotently', async () => {
    const task = await tasks.create({ prompt: 'Fix the thing\nmore detail' });
    const archive = archiveFor();
    const [d1, d2] = await Promise.all([archive.ensure(task), archive.ensure(task)]);
    expect(d1).toBe(d2);
    expect(d1).toBe(join(dir, 'archive', 'default', `${task.id}-${task.archiveId}`));
    const manifest = JSON.parse(readFileSync(join(d1, 'archive.json'), 'utf8'));
    expect(manifest).toMatchObject({
      taskId: task.id,
      archiveId: task.archiveId,
      trackerRef: null,
      title: 'Fix the thing',
      workspace: 'Default',
      workspaceId: task.workspaceId,
      createdAt: new Date(task.createdAt).toISOString(),
      dispositions: [],
      exports: [],
    });
    writeFileSync(join(d1, 'archive.json'), '{"custom":true}');
    await archive.ensure(task);
    expect(readFileSync(join(d1, 'archive.json'), 'utf8')).toBe('{"custom":true}');
    expect(readdirSync(d1).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('keeps archives separate when a recreated DB reuses a task id', async () => {
    const first = await tasks.create({ prompt: 'old' });
    const oldDir = await archiveFor().ensure(first);
    await db.close();

    const dbDir = mkdtempSync(join(tmpdir(), 'harmonic-archive-db-'));
    try {
      ({ db, tasks } = await openDb(dbDir));
      const second = await tasks.create({ prompt: 'new' });
      expect(second.id).toBe(first.id);
      const newDir = await archiveFor().ensure(second);
      expect(newDir).not.toBe(oldDir);
      expect(JSON.parse(readFileSync(join(oldDir, 'archive.json'), 'utf8')).title).toBe('old');
      expect(JSON.parse(readFileSync(join(newDir, 'archive.json'), 'utf8')).title).toBe('new');
    } finally {
      await db.close();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it('writes prompt.md and acp.jsonl in order', async () => {
    const task = await tasks.create({ prompt: 'p' });
    const writer = archiveFor().stepRun(task, 2, REF);
    writer.appendPrompt('first');
    writer.appendUpdate({ n: 1 });
    writer.appendPrompt('second');
    writer.appendUpdate({ n: 2 });
    await writer.close();
    await writer.close();
    const stepDir = await writer.dir;
    expect(stepDir.endsWith(join('attempts', '2', 'steps', '1-implement-1'))).toBe(true);
    expect(readFileSync(join(stepDir, 'prompt.md'), 'utf8')).toBe('first\n\n---\n\nsecond');
    const lines = readFileSync(join(stepDir, 'acp.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.update.n)).toEqual([1, 2]);
    expect(typeof lines[0].ts).toBe('number');
  });

  it('reports each prompt\'s 0-based index, continuing across a reopened writer', async () => {
    const task = await tasks.create({ prompt: 'p' });
    const first = archiveFor().stepRun(task, 1, REF);
    expect(first.promptLocator).toBe('steps/1-implement-1/prompt.md');
    expect([await first.appendPrompt('a'), await first.appendPrompt('b')]).toEqual([0, 1]);
    await first.close();
    const reopened = archiveFor().stepRun(task, 1, REF);
    expect(await reopened.appendPrompt('c')).toBe(2);
    await reopened.close();
    expect(await reopened.appendPrompt('d')).toBeNull();
    const read = (index: number) => archiveFor().readResolvedPrompt(task, 1, 'steps/1-implement-1/prompt.md', index);
    expect(await Promise.all([0, 1, 2, 3].map(read))).toEqual(['a', 'b', 'c', null]);
  });

  it('reads each prompt back by index even when an earlier prompt contains the separator or multibyte text', async () => {
    const task = await tasks.create({ prompt: 'p' });
    const prompts = ['ticket body\n\n---\n\nwith a rule — é', 'second', '\n\n---\n\n', 'last'];
    const writer = archiveFor().stepRun(task, 1, REF);
    const indexes = [];
    for (const text of prompts) indexes.push(await writer.appendPrompt(text));
    await writer.close();
    expect(indexes).toEqual([0, 1, 2, 3]);
    const reopened = archiveFor().stepRun(task, 1, REF);
    expect(await reopened.appendPrompt('after reopen')).toBe(4);
    await reopened.close();
    const read = (index: number) => archiveFor().readResolvedPrompt(task, 1, 'steps/1-implement-1/prompt.md', index);
    expect(await Promise.all([0, 1, 2, 3, 4, 5].map(read))).toEqual([...prompts, 'after reopen', null]);
  });

  describe('prompt sidecar degraded paths', () => {
    const LOCATOR = 'steps/1-implement-1/prompt.md';
    const SEP = '\n\n---\n\n';

    it('numbers prompts after a legacy file with no sidecar from the legacy count, and reads every one back', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const dirPath = await archiveFor().ensure(task);
      const stepPath = join(dirPath, 'attempts', '1', 'steps', '1-implement-1');
      mkdirSync(stepPath, { recursive: true });
      writeFileSync(join(stepPath, 'prompt.md'), `legacy zero${SEP}legacy one`);
      const writer = archiveFor().stepRun(task, 1, REF);
      expect(await writer.appendPrompt('new two')).toBe(2);
      expect(await writer.appendPrompt('new three')).toBe(3);
      await writer.close();
      const archive = archiveFor();
      const read = (index: number) => archive.readResolvedPrompt(task, 1, LOCATOR, index);
      expect(await Promise.all([0, 1, 2, 3, 4].map(read))).toEqual(['legacy zero', 'legacy one', 'new two', 'new three', null]);
      expect(await archive.readArchivedPromptSegments(task, 1, LOCATOR)).toEqual(['legacy zero', 'legacy one', 'new two', 'new three']);
    });

    it('keeps later indexes aligned when a sidecar line was lost', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const writer = archiveFor().stepRun(task, 1, REF);
      for (const text of ['zero', 'one\n\n---\n\nwith a rule', 'two']) await writer.appendPrompt(text);
      await writer.close();
      const sidecarPath = join(await writer.dir, 'prompt.index.jsonl');
      const lines = readFileSync(sidecarPath, 'utf8').trim().split('\n');
      writeFileSync(sidecarPath, `${lines[0]}\n${lines[2]}\n`);
      const reopened = archiveFor().stepRun(task, 1, REF);
      expect(await reopened.appendPrompt('three')).toBe(3);
      await reopened.close();
      const archive = archiveFor();
      const read = (index: number) => archive.readResolvedPrompt(task, 1, LOCATOR, index);
      expect(await Promise.all([0, 1, 2, 3].map(read))).toEqual(['zero', 'one\n\n---\n\nwith a rule', 'two', 'three']);
      expect(await archive.readArchivedPromptSegments(task, 1, LOCATOR)).toEqual(['zero', 'one\n\n---\n\nwith a rule', 'two', 'three']);
    });

    it('falls back to separator splitting when the sidecar is corrupt, and still never reuses an index', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const writer = archiveFor().stepRun(task, 1, REF);
      await writer.appendPrompt('zero');
      await writer.appendPrompt('one');
      await writer.close();
      writeFileSync(join(await writer.dir, 'prompt.index.jsonl'), '{"index":0,"start":0,"length":9999}\nnot json\n');
      const reopened = archiveFor().stepRun(task, 1, REF);
      expect(await reopened.appendPrompt('two')).toBe(2);
      await reopened.close();
      expect(await archiveFor().readArchivedPromptSegments(task, 1, LOCATOR)).toEqual(['zero', 'one', 'two']);
      expect(await archiveFor().readResolvedPrompt(task, 1, LOCATOR, 1)).toBe('one');
    });

    it('reads one prompt with a ranged read (sidecar chunk plus the prompt chunk), not the whole 300 KB file', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const writer = archiveFor().stepRun(task, 1, REF);
      await writer.appendPrompt('small first');
      await writer.appendPrompt('x'.repeat(300_000));
      await writer.appendPrompt('small last');
      await writer.close();
      const chunks: number[] = [];
      const yieldNow = async () => { chunks.push(1); };
      expect(await archiveFor().readResolvedPrompt(task, 1, LOCATOR, 0, yieldNow)).toBe('small first');
      expect(chunks).toHaveLength(2);
      chunks.length = 0;
      expect(await archiveFor().readResolvedPrompt(task, 1, LOCATOR, 2, yieldNow)).toBe('small last');
      expect(chunks).toHaveLength(2);
    });
  });

  it('appends a resolution prompt under the Attempt for a Task owner and an Epic owner', async () => {
    const task = await tasks.create({ prompt: 'p' });
    const archive = archiveFor();
    expect(await archive.appendResolutionPrompt(task, 2, 'task-conflict', 1, 'task resolver prompt')).toEqual({
      locator: 'resolution/task-conflict-1/prompt.md',
      promptIndex: 0,
    });
    expect(readFileSync(join(await archive.ensure(task), 'attempts', '2', 'resolution', 'task-conflict-1', 'prompt.md'), 'utf8')).toBe('task resolver prompt');
    const owner = { workspaceId: 1, epicRef: trackerRef(9) };
    await archive.appendResolutionPrompt(owner, 3, 'epic-resolve', 1, 'one');
    expect(await archive.appendResolutionPrompt(owner, 3, 'epic-resolve', 1, 'two')).toEqual({ locator: 'resolution/epic-resolve-1/prompt.md', promptIndex: 1 });
    expect(await archive.readArchivedPrompt(owner, 3, 'resolution/epic-resolve-1/prompt.md')).toBe('one\n\n---\n\ntwo');
  });

  it('appends a later turn of the same Attempt to the existing prompt.md and acp.jsonl', async () => {
    const task = await tasks.create({ prompt: 'p' });
    const archive = archiveFor();
    const first = archive.stepRun(task, 1, REF);
    first.appendPrompt('first');
    first.appendUpdate({ n: 1 });
    await first.close();
    const second = archive.stepRun(task, 1, REF);
    second.appendPrompt('second');
    second.appendUpdate({ n: 2 });
    await second.close();
    const stepDir = await second.dir;
    expect(readFileSync(join(stepDir, 'prompt.md'), 'utf8')).toBe('first\n\n---\n\nsecond');
    const lines = readFileSync(join(stepDir, 'acp.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.update.n)).toEqual([1, 2]);
  });

  it('archives every implementation prompt of a multi-turn Attempt (first, steer, continue, commit nudge) in order', async () => {
    const task = await tasks.create({ prompt: 'p' });
    const archive = archiveFor();
    const driver = { prompt: async () => ({ stopReason: 'end_turn' }) } as unknown as AcpDriver;
    const turns = ['first prompt', 'steer: use the cache', 'continue the work', 'commit your changes'];
    for (const text of turns) {
      const step = archive.stepRun(task, 1, REF);
      await promptTurn(driver, text, () => {}, step);
      await step.close();
    }
    const prompt = await archive.readArchivedPrompt(task, 1, 'steps/1-implement-1/prompt.md');
    expect(prompt).toBe(turns.join('\n\n---\n\n'));
  });

  it('records one prompt_sent marker per archived prompt, and none without an archive', async () => {
    const task = await tasks.create({ prompt: 'p' });
    const archive = archiveFor();
    const driver = { prompt: async () => ({ stopReason: 'end_turn' }) } as unknown as AcpDriver;
    const recorded: unknown[] = [];
    const step = archive.stepRun(task, 1, REF);
    await promptTurn(driver, 'one', (_type, payload) => recorded.push(payload), step);
    await promptTurn(driver, 'two', (_type, payload) => recorded.push(payload), step);
    await step.close();
    expect(recorded).toEqual([{ event: 'prompt_sent' }, { event: 'prompt_sent' }]);
    const bare: unknown[] = [];
    await promptTurn(driver, 'three', (_type, payload) => bare.push(payload));
    expect(bare).toEqual([]);
  });

  it('copies the native transcript and subagent files', async () => {
    const task = await tasks.create({ prompt: 'p' });
    const src = join(dir, 'src-projects');
    mkdirSync(join(src, 'sess-1', 'subagents'), { recursive: true });
    writeFileSync(join(src, 'sess-1.jsonl'), 'root\n');
    writeFileSync(join(src, 'sess-1', 'subagents', 'agent-a.jsonl'), 'sub\n');
    writeFileSync(join(src, 'sess-1', 'subagents', 'agent-a.meta.json'), '{}');

    const archive = archiveFor();
    const writer = archive.stepRun(task, 1, REF);
    await writer.copyNative('claude', join(src, 'sess-1.jsonl'));
    await writer.close();
    const native = join(await writer.dir, 'native');
    expect(readFileSync(join(native, 'sess-1.jsonl'), 'utf8')).toBe('root\n');
    expect(readFileSync(join(native, 'sess-1', 'subagents', 'agent-a.jsonl'), 'utf8')).toBe('sub\n');
    expect(existsSync(join(native, 'sess-1', 'subagents', 'agent-a.meta.json'))).toBe(true);

    writeFileSync(join(src, 'sess-1.jsonl'), 'root grown\n');
    const again = archive.stepRun(task, 1, REF);
    await again.copyNative('claude', join(src, 'sess-1.jsonl'));
    await again.close();
    expect(readFileSync(join(native, 'sess-1.jsonl'), 'utf8')).toBe('root grown\n');
  });

  describe('archivedTranscript', () => {
    it('finds the implementation copy by basename, or the only jsonl when no path is known', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const archive = archiveFor();
      const src = join(dir, 'src');
      mkdirSync(src, { recursive: true });
      writeFileSync(join(src, 'sess-1.jsonl'), 'root\n');
      const writer = archive.stepRun(task, 2, REF);
      await writer.copyNative('claude', join(src, 'sess-1.jsonl'));
      await writer.close();
      const expected = join(await archive.ensure(task), 'attempts', '2', 'steps', '1-implement-1', 'native', 'sess-1.jsonl');
      expect(await archive.archivedTranscript(task, 2, 'implementation', '/gone/elsewhere/sess-1.jsonl', 'claude')).toBe(expected);
      expect(await archive.archivedTranscript(task, 2, 'implementation', null, 'claude')).toBe(expected);
      expect(await archive.archivedTranscript(task, 2, 'implementation', '/gone/other.jsonl', 'claude')).toBeNull();
      expect(await archive.archivedTranscript(task, 3, 'implementation', null, 'claude')).toBeNull();
    });

    it('lays out one directory per step run and still finds a legacy implementation copy', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const archive = archiveFor();
      const src = join(dir, 'src');
      mkdirSync(src, { recursive: true });
      writeFileSync(join(src, 'sess-1.jsonl'), 'root\n');
      const out = await archive.stepRunOutputLog(task, 1, { pass: null, stepId: 'build', stepRunId: 9 });
      expect(out?.key).toBe('steps/_-build-9/output.log');
      expect(out?.path.endsWith(join('attempts', '1', 'steps', '_-build-9', 'output.log'))).toBe(true);
      await archive.copyNative(task, 4, 'claude', join(src, 'sess-1.jsonl'));
      expect(await archive.archivedTranscript(task, 4, 'implementation', null, 'claude')).toBe(join(await archive.ensure(task), 'attempts', '4', 'implementation', 'native', 'sess-1.jsonl'));
    });

    it('returns null for a null path when the native dir holds several jsonl files', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const archive = archiveFor();
      const native = join(await archive.ensure(task), 'attempts', '1', 'steps', '1-implement-1', 'native');
      mkdirSync(native, { recursive: true });
      writeFileSync(join(native, 'a.jsonl'), 'a');
      writeFileSync(join(native, 'b.jsonl'), 'b');
      expect(await archive.archivedTranscript(task, 1, 'implementation', null, 'claude')).toBeNull();
    });

    it('scans every stage and step for a verification copy', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const archive = archiveFor();
      const src = join(dir, 'src');
      mkdirSync(src, { recursive: true });
      writeFileSync(join(src, 'crit.jsonl'), 'c\n');
      const native = join(await archive.ensure(task), 'attempts', '1', 'verification', 'post-merge', 'critic-9', 'native');
      mkdirSync(native, { recursive: true });
      writeFileSync(join(native, 'crit.jsonl'), 'c\n');
      const expected = join(native, 'crit.jsonl');
      expect(await archive.archivedTranscript(task, 1, 'verification', '/x/crit.jsonl', 'claude')).toBe(expected);
      expect(await archive.archivedTranscript(task, 1, 'verification', null, 'claude')).toBeNull();
      expect(await archive.archivedTranscript(task, 1, 'verification', '/x/../../etc/passwd', 'claude')).toBeNull();
    });

    it('resolves under an epic root', async () => {
      const archive = archiveFor();
      const owner = { workspaceId: 1, epicRef: trackerRef(5) };
      expect(await archive.archivedTranscript(owner, 1, 'verification', '/x/e.jsonl', 'claude')).toBeNull();
      const src = join(dir, 'src');
      mkdirSync(src, { recursive: true });
      writeFileSync(join(src, 'e.jsonl'), 'e\n');
      const native = join(await archive.ensureEpic(1, trackerRef(5)), 'attempts', '1', 'verification', 'pre-merge', 'critic-1', 'native');
      mkdirSync(native, { recursive: true });
      writeFileSync(join(native, 'e.jsonl'), 'e\n');
      expect(await archive.archivedTranscript(owner, 1, 'verification', '/x/e.jsonl', 'claude')).toBe(join(native, 'e.jsonl'));
    });

    it('keeps Subagent transcripts readable from the archived copy', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const archive = archiveFor();
      const line = (ts: string, content: unknown[], extra: Record<string, unknown> = {}) =>
        JSON.stringify({ type: 'assistant', timestamp: ts, message: { role: 'assistant', content }, ...extra });
      const src = join(dir, 'src');
      mkdirSync(join(src, 'sess', 'subagents'), { recursive: true });
      writeFileSync(join(src, 'sess.jsonl'), line('2026-08-21T10:01:00.000Z', [{ type: 'tool_use', id: 'toolu_1', name: 'Agent', input: { description: 'Map', subagent_type: 'Explore', prompt: 'x' } }]));
      writeFileSync(join(src, 'sess', 'subagents', 'agent-x.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Map', toolUseId: 'toolu_1' }));
      writeFileSync(join(src, 'sess', 'subagents', 'agent-x.jsonl'), line('2026-08-21T10:01:02.000Z', [{ type: 'text', text: 'looking' }], { agentId: 'x', isSidechain: true }));
      await archive.copyNative(task, 1, 'claude', join(src, 'sess.jsonl'));
      const path = await archive.archivedTranscript(task, 1, 'implementation', join(src, 'sess.jsonl'), 'claude');
      const log = await readTranscriptLog({ harness: 'claude', path, startedAt: Date.parse('2026-08-21T10:00:00.000Z'), finishedAt: null });
      const texts = log.status === 'available' ? log.events.map((e) => (e.payload as { content?: { text?: string } }).content?.text) : [];
      expect(texts).toContain('looking');
    });

    it('archives Antigravity sessions that share a basename under their brain-relative path, with Subagents', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const archive = archiveFor();
      const brain = join(dir, 'brain');
      const log = (id: string) => join(brain, id, '.system_generated', 'logs', 'transcript.jsonl');
      for (const id of ['sess-a', 'sess-b', 'sub-1']) {
        mkdirSync(dirname(log(id)), { recursive: true });
        writeFileSync(log(id), `${id}\n`);
      }
      const descriptor = join(brain, 'sess-a', '.system_generated', 'subagents', 'sub-1.json');
      mkdirSync(dirname(descriptor), { recursive: true });
      writeFileSync(descriptor, '{"id":"sub-1"}');
      const writer = archive.stepRun(task, 1, REF);
      await writer.copyNative('antigravity', log('sess-a'));
      await writer.copyNative('antigravity', log('sess-b'));
      await writer.close();
      const native = join(await archive.ensure(task), 'attempts', '1', 'steps', '1-implement-1', 'native');
      const a = await archive.archivedTranscript(task, 1, 'implementation', log('sess-a'), 'antigravity');
      const b = await archive.archivedTranscript(task, 1, 'implementation', log('sess-b'), 'antigravity');
      expect(a).toBe(join(native, 'sess-a', '.system_generated', 'logs', 'transcript.jsonl'));
      expect(b).toBe(join(native, 'sess-b', '.system_generated', 'logs', 'transcript.jsonl'));
      expect(readFileSync(a!, 'utf8')).toBe('sess-a\n');
      expect(readFileSync(b!, 'utf8')).toBe('sess-b\n');
      expect(readFileSync(join(native, 'sub-1', '.system_generated', 'logs', 'transcript.jsonl'), 'utf8')).toBe('sub-1\n');
      expect(readFileSync(join(native, 'sess-a', '.system_generated', 'subagents', 'sub-1.json'), 'utf8')).toBe('{"id":"sub-1"}');
      expect(await archive.archivedTranscript(task, 1, 'implementation', join(dir, 'elsewhere', 'transcript.jsonl'), 'antigravity')).toBeNull();
    });

    it('reads an Antigravity transcript, Subagents included, once the native files are gone', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const archive = archiveFor();
      const brain = join(dir, 'brain');
      cpSync(join(import.meta.dirname, 'fixtures', 'antigravity-brain'), brain, { recursive: true });
      const native = join(brain, '26f90767-4f68-48e8-a118-c2c6b08fc0ec', '.system_generated', 'logs', 'transcript.jsonl');
      const read = (path: string | null) => readTranscriptLog({ harness: 'antigravity', path, startedAt: 0, finishedAt: null });
      const before = await read(native);
      await archive.copyNative(task, 1, 'antigravity', native);
      rmSync(brain, { recursive: true });
      expect((await read(native)).status).toBe('unavailable');
      const archived = await read(await archive.archivedTranscript(task, 1, 'implementation', native, 'antigravity'));
      expect(archived).toEqual(before);
      expect(JSON.stringify(archived)).toContain('invoke_subagent Inner Helper');
    });

    it('does not create an archive for a task that has none', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const archive = archiveFor();
      expect(await archive.archivedTranscript(task, 1, 'implementation', '/x/a.jsonl', 'claude')).toBeNull();
      expect(existsSync(join(dir, 'archive'))).toBe(false);
    });
  });

  it('does nothing for a null or missing transcript', async () => {
    const task = await tasks.create({ prompt: 'p' });
    const archive = archiveFor();
    await archive.copyNative(task, 1, 'claude', null);
    await archive.copyNative(task, 1, 'claude', join(dir, 'nope.jsonl'));
    const writer = archive.stepRun(task, 3, REF);
    await writer.copyNative('claude', null);
    await writer.copyNative('claude', join(dir, 'nope.jsonl'));
    await writer.close();
    expect(existsSync(join(await writer.dir, 'native'))).toBe(false);
  });

  it('lays out step runs and keeps concurrent writers separate', async () => {
    const task = await tasks.create({ prompt: 'p' });
    const archive = archiveFor();
    const a = archive.stepRun(task, 2, { pass: 1, stepId: 'critic-a', stepRunId: 1 });
    const b = archive.stepRun(task, 2, { pass: null, stepId: 'critic-b', stepRunId: 2 });
    const a2 = archive.stepRun(task, 2, { pass: 1, stepId: 'critic-c', stepRunId: 3 });
    a.appendPrompt('prompt a');
    b.appendPrompt('prompt b');
    for (let n = 0; n < 5; n++) {
      a.appendUpdate({ from: 'a', n });
      b.appendUpdate({ from: 'b', n });
      a2.appendUpdate({ from: 'c', n });
    }
    await Promise.all([a.close(), b.close(), a2.close()]);
    const root = await archive.ensure(task);
    const aDir = join(root, 'attempts', '2', 'steps', '1-critic-a-1');
    const bDir = join(root, 'attempts', '2', 'steps', '_-critic-b-2');
    expect(await a.dir).toBe(aDir);
    expect(await b.dir).toBe(bDir);
    expect(readFileSync(join(aDir, 'prompt.md'), 'utf8')).toBe('prompt a');
    expect(readFileSync(join(bDir, 'prompt.md'), 'utf8')).toBe('prompt b');
    const froms = (d: string) =>
      readFileSync(join(d, 'acp.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).update.from);
    expect(froms(aDir)).toEqual(['a', 'a', 'a', 'a', 'a']);
    expect(froms(bDir)).toEqual(['b', 'b', 'b', 'b', 'b']);
  });

  it('keeps an opaque epic ref with path separators inside the archive root', async () => {
    const task = await tasks.create({ prompt: 'p' });
    const archive = archiveFor();
    const d = await archive.ensureEpic(task.workspaceId!, trackerRef('../../escape'));
    const root = join(dir, 'archive', 'default');
    expect(dirname(d)).toBe(root);
    expect(existsSync(join(d, 'archive.json'))).toBe(true);
    expect(existsSync(join(dir, 'escape'))).toBe(false);
  });

  it('creates an epic archive idempotently and lays out an epic critic step', async () => {
    const task = await tasks.create({ prompt: 'p' });
    const workspaceId = task.workspaceId!;
    const archive = archiveFor();
    const [d1, d2] = await Promise.all([archive.ensureEpic(workspaceId, trackerRef(42)), archive.ensureEpic(workspaceId, trackerRef(42))]);
    expect(d1).toBe(d2);
    expect(d1).toBe(join(dir, 'archive', 'default', 'epic-42'));
    const manifest = JSON.parse(readFileSync(join(d1, 'archive.json'), 'utf8'));
    expect(manifest).toMatchObject({ epicRef: '42', workspace: 'Default', workspaceId, title: 'Epic #42', dispositions: [], exports: [] });
    expect(typeof manifest.createdAt).toBe('string');
    writeFileSync(join(d1, 'archive.json'), '{"custom":true}');
    await archive.ensureEpic(workspaceId, trackerRef(42));
    expect(readFileSync(join(d1, 'archive.json'), 'utf8')).toBe('{"custom":true}');
    expect(readdirSync(d1).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  describe('operator input record', () => {
    const readLines = (path: string) => readFileSync(path, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));

    it('appends ordered JSONL lines with ts, actor, action and text', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const archive = archiveFor();
      await archive.recordOperatorInput(task, { actor: 'operator', action: 'steer', text: 'look again' });
      await archive.recordOperatorInput(task, { actor: 'agent', action: 'pause', text: null });
      const lines = readLines(join(await archive.ensure(task), 'operator-inputs.jsonl'));
      expect(lines).toEqual([
        { ts: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), actor: 'operator', action: 'steer', text: 'look again' },
        { ts: expect.any(String), actor: 'agent', action: 'pause', text: null },
      ]);
    });

    it('keeps concurrent appends whole and in call order', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const archive = archiveFor();
      const texts = Array.from({ length: 25 }, (_, n) => `input ${n} ${'x'.repeat(n * 50)}`);
      await Promise.all(texts.map((text) => archive.recordOperatorInput(task, { actor: 'operator', action: 'steer', text })));
      const lines = readLines(join(await archive.ensure(task), 'operator-inputs.jsonl'));
      expect(lines.map((l) => l.text)).toEqual(texts);
    });

    it('marks deletion in archive.json and preserves the other fields', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const archive = archiveFor();
      const archiveDir = await archive.ensure(task);
      const before = JSON.parse(readFileSync(join(archiveDir, 'archive.json'), 'utf8'));
      await archive.recordDeletion(task, 'operator');
      const after = JSON.parse(readFileSync(join(archiveDir, 'archive.json'), 'utf8'));
      expect(after).toEqual({ ...before, deleted: { at: expect.stringMatching(/^\d{4}-/), actor: 'operator' } });
      expect(readdirSync(archiveDir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    });

    it('keeps both the deletion mark and every Export record when they race', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const archive = archiveFor();
      const archiveDir = await archive.ensure(task);
      const entry = (n: number) => ({ destination: 'directory' as const, disposition: 'deleted', file: null, status: 'failed' as const, at: `t${n}` });
      await Promise.all([
        ...Array.from({ length: 10 }, (_, n) => archive.recordExport(task, entry(n))),
        archive.recordDeletion(task, 'operator'),
        ...Array.from({ length: 10 }, (_, n) => archive.recordExport(task, entry(n + 10))),
      ]);
      const body = JSON.parse(readFileSync(join(archiveDir, 'archive.json'), 'utf8'));
      expect(body.deleted).toMatchObject({ actor: 'operator' });
      expect(body.exports).toHaveLength(20);
    });

    it('does not create an Archive just to mark it deleted', async () => {
      const task = await tasks.create({ prompt: 'p' });
      await archiveFor().recordDeletion(task, 'agent');
      expect(existsSync(join(dir, 'archive'))).toBe(false);
    });

    it('never throws when the write fails', async () => {
      const task = await tasks.create({ prompt: 'p' });
      const archive = new TaskArchive({ dataDir: dir, ensureArchiveId: () => Promise.reject(new Error('boom')), workspaceName: async () => null });
      await expect(archive.recordOperatorInput({ ...task, archiveId: null }, { actor: 'operator', action: 'pause', text: null })).resolves.toBeUndefined();
    });
  });
});
