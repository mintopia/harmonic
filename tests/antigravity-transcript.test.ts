import { describe, expect, it } from 'vitest';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adapterFor } from '../src/execution/harness/registry.js';
import { readTranscriptLog } from '../src/execution/transcript-log.js';
import { collectUsage, type ProcessNode } from '../src/execution/usage.js';
import { baselineConfig } from '../src/config.js';

// Recorded from `agy` 1.6.5 over ACP, with paths and hook output replaced.
const BRAIN = fileURLToPath(new URL('fixtures/antigravity-brain', import.meta.url));
const NESTED = '26f90767-4f68-48e8-a118-c2c6b08fc0ec';
const OUTER = 'e48df0e7-be4c-4077-a7bc-da575702c6a3';
const INNER = 'a01a6fa0-de71-4183-85cb-e4a48b26eaf8';
const TOOLS = '0020bc21-878f-4c7f-82a7-638d0d897f74';
const CHECKER = '50bb47f1-f4a2-414c-a902-13b8e6f93d5b';

const usage = adapterFor('antigravity').usage!;
const logOf = (brain: string, id: string) => join(brain, id, '.system_generated', 'logs', 'transcript.jsonl');
const descriptorOf = (brain: string, parent: string, id: string) => join(brain, parent, '.system_generated', 'subagents', `${id}.json`);
const tokens = (inputTokens: number, cacheReadTokens: number, outputTokens: number) => ({ inputTokens, cacheReadTokens, outputTokens, cacheWriteTokens: 0 });
const emptyBrain = () => mkdtempSync(join(tmpdir(), 'agy-brain-'));
const copyBrain = () => {
  const brain = emptyBrain();
  cpSync(BRAIN, brain, { recursive: true });
  return brain;
};
const parse = (brain: string, sessionId: string) => usage.parse!({ sessionLogDir: brain, cwd: '/w', sessionId });
const readerFor = (brain: string, sessionId: string) => usage.createTailReader!({ sessionLogDir: brain, cwd: '/w', sessionId });
const flatten = (node: ProcessNode): ProcessNode[] => [node, ...node.children.flatMap(flatten)];

describe('Antigravity Usage', () => {
  it('breaks Usage down by model across Subagents at every depth', () => {
    expect(parse(BRAIN, NESTED)!.usage.models).toEqual({
      'gemini-4-neon-low': tokens(25_075, 48_275, 374),
      'gemini-3.5-flash-lite': tokens(43_363, 61_305, 836),
    });
    expect(parse(BRAIN, TOOLS)!.usage.models).toEqual({
      'gemini-4-neon-low': tokens(29_424, 63_649, 7_063),
      'gemini-3.5-flash-lite': tokens(27_076, 58_483, 708),
    });
  });

  it('shows each Subagent in the Process Tree with its name, model, Usage and status', () => {
    const { tree } = parse(BRAIN, NESTED)!;
    expect(flatten(tree).map(({ children: _children, toolUseId: _toolUseId, ...node }) => node)).toEqual([
      { id: NESTED, name: 'root', depth: 0, model: 'gemini-4-neon-low', usage: tokens(25_075, 48_275, 374), contextTokens: 18_608, lastTool: 'invoke_subagent', status: 'active' },
      { id: OUTER, name: 'Outer Helper', depth: 1, model: 'gemini-3.5-flash-lite', usage: tokens(24_243, 46_394, 782), contextTokens: 18_151, lastTool: 'send_message', status: 'inactive' },
      { id: INNER, name: 'Inner Helper', depth: 2, model: 'gemini-3.5-flash-lite', usage: tokens(19_120, 14_911, 54), contextTokens: 17_067, lastTool: 'send_message', status: 'inactive' },
    ]);
  });

  it('attributes output to the tools each response called', () => {
    const { turns } = parse(BRAIN, TOOLS)!;
    expect(turns!.slice(0, 3).map((turn) => [turn.usage.outputTokens, turn.tools])).toEqual([
      [6_746, ['write_file']],
      [234, ['run_command', 'invoke_subagent']],
      [33, []],
    ]);
  });

  it('totals the whole Session, not the last turn that ACP reports', () => {
    const brain = copyBrain();
    rmSync(descriptorOf(brain, NESTED, OUTER));
    const collected = collectUsage({
      harnessId: 'antigravity',
      harness: { ...baselineConfig().harnesses.antigravity, sessionLogDir: brain },
      cwd: '/w',
      sessionId: NESTED,
      promptResult: { usage: { inputTokens: 2_137, outputTokens: 23, cachedReadTokens: 16_471, cachedWriteTokens: 0, totalTokens: 18_631 } },
    });
    expect(collected!.totals).toMatchObject(tokens(25_075, 48_275, 374));
  });

  it('keeps a Subagent active until it stops calling tools, and while its own Subagent runs', () => {
    const brain = copyBrain();
    const rows = readFileSync(logOf(brain, INNER), 'utf8').split('\n');
    writeFileSync(logOf(brain, INNER), `${rows.slice(0, 3).join('\n')}\n`);
    const status = () => flatten(parse(brain, NESTED)!.tree).slice(1).map((node) => node.status);
    expect(status()).toEqual(['active', 'active']);
    const killed = readFileSync(descriptorOf(brain, OUTER, INNER), 'utf8').replace('SUBAGENT_STATE_ALIVE', 'SUBAGENT_STATE_KILLED');
    writeFileSync(descriptorOf(brain, OUTER, INNER), killed);
    expect(status()).toEqual(['inactive', 'inactive']);
  });

  it('lists a Subagent whose log or descriptor is not complete yet', () => {
    const brain = copyBrain();
    rmSync(join(brain, INNER), { recursive: true });
    writeFileSync(descriptorOf(brain, OUTER, INNER), '{"conversationId":');
    expect(flatten(parse(brain, NESTED)!.tree)[2]).toMatchObject({ id: INNER, name: 'subagent', model: 'unknown', usage: tokens(0, 0, 0), status: 'active' });
  });

  it('ends when descriptors point back at an ancestor', () => {
    const brain = copyBrain();
    mkdirSync(join(brain, INNER, '.system_generated', 'subagents'), { recursive: true });
    cpSync(descriptorOf(brain, NESTED, OUTER), descriptorOf(brain, INNER, OUTER));
    expect(flatten(parse(brain, NESTED)!.tree).map((node) => node.id)).toEqual([NESTED, OUTER, INNER]);
  });

  it('lists a Subagent whose descriptor cannot be read, from a full parse and live', async () => {
    const brain = copyBrain();
    rmSync(descriptorOf(brain, OUTER, INNER));
    mkdirSync(descriptorOf(brain, OUTER, INNER));
    const parsed = parse(brain, NESTED);
    expect(flatten(parsed!.tree)[2]).toMatchObject({ id: INNER, name: 'subagent', usage: tokens(19_120, 14_911, 54) });
    expect(await readerFor(brain, NESTED).sample()).toEqual(parsed);
  });

  it('has nothing to report before a log exists, or for an unsafe session id', () => {
    expect(parse(emptyBrain(), NESTED)).toBeNull();
    expect(parse(BRAIN, `../antigravity-brain/${NESTED}`)).toBeNull();
    expect(usage.sessionLogFile({ sessionLogDir: BRAIN, cwd: '/w', sessionId: null })).toBeNull();
  });
});

describe('Antigravity live Usage', () => {
  it('counts a half-written last line once, when it completes', async () => {
    const brain = emptyBrain();
    const log = logOf(brain, NESTED);
    mkdirSync(join(log, '..'), { recursive: true });
    const recorded = readFileSync(logOf(BRAIN, NESTED));
    const lastRow = recorded.lastIndexOf('\n', recorded.length - 2) + 1;
    const reader = readerFor(brain, NESTED);
    expect(await reader.sample()).toBeNull();

    writeFileSync(log, recorded.subarray(0, lastRow + 40));
    expect((await reader.sample())!.usage.models).toEqual({ 'gemini-4-neon-low': tokens(22_938, 31_804, 351) });
    expect(parse(brain, NESTED)!.usage.models).toEqual({ 'gemini-4-neon-low': tokens(22_938, 31_804, 351) });

    appendFileSync(log, recorded.subarray(lastRow + 40, recorded.length - 1));
    const complete = { 'gemini-4-neon-low': tokens(25_075, 48_275, 374) };
    expect((await reader.sample())!.usage.models).toEqual(complete);
    appendFileSync(log, '\n');
    expect((await reader.sample())!.usage.models).toEqual(complete);
    expect(reader.latest()!.usage.models).toEqual(complete);
  });

  it('picks up Subagents that appear after the first sample, matching a full parse', async () => {
    const brain = copyBrain();
    const descriptor = descriptorOf(brain, NESTED, OUTER);
    rmSync(descriptor);
    const reader = readerFor(brain, NESTED);
    expect((await reader.sample())!.tree.children).toEqual([]);
    cpSync(descriptorOf(BRAIN, NESTED, OUTER), descriptor);
    expect(await reader.sample()).toEqual(parse(BRAIN, NESTED));
  });
});

describe('Antigravity transcript', () => {
  const read = (path: string) => readTranscriptLog({ harness: 'antigravity', path, startedAt: 0, finishedAt: null });
  const payloads = async (id: string) => {
    const log = await read(logOf(BRAIN, id));
    if (log.status !== 'available') throw new Error('transcript unavailable');
    return log.events.map((event) => event.payload as Record<string, any>);
  };

  it('finds the log from the Session id alone', async () => {
    expect(await usage.resolveTranscriptPath!({ sessionLogDir: BRAIN, sessionId: TOOLS })).toBe(logOf(BRAIN, TOOLS));
    expect(await usage.resolveTranscriptPath!({ sessionLogDir: emptyBrain(), sessionId: TOOLS })).toBeNull();
    expect(await usage.resolveTranscriptPath!({ sessionLogDir: BRAIN, sessionId: '../x' })).toBeNull();
  });

  it('shows thoughts, replies and tool calls with readable targets', async () => {
    const main = (await payloads(TOOLS)).filter((payload) => !payload._meta?.claudeCode?.parentToolUseId);
    expect(main.map((payload) => [payload.sessionUpdate, payload.title ?? payload.content.text.trim().slice(0, 24)])).toEqual([
      ['agent_thought_chunk', 'Execution path requires '],
      ['tool_call', 'write_file /home/dev/project/notes.txt'],
      ['tool_call', 'run_command wc -l notes.txt'],
      ['tool_call', 'invoke_subagent Line Checker'],
      ['agent_message_chunk', 'Waiting for the Line Che'],
      ['agent_message_chunk', 'finished'],
    ]);
  });

  it('threads each Subagent under the call that spawned it', async () => {
    const events = await payloads(NESTED);
    const spawn = (role: string) => events.find((payload) => payload.title === `invoke_subagent ${role}`)!;
    const lane = (id: string) => events.filter((payload) => payload._meta?.claudeCode?.parentToolUseId === id);
    expect(lane(spawn('Outer Helper').toolCallId)).toContain(spawn('Inner Helper'));
    expect(lane(spawn('Inner Helper').toolCallId).map((payload) => payload.title ?? payload.content.text.trim())).toEqual([`send_message ok`, 'ok']);
    const [outer] = parse(BRAIN, NESTED)!.tree.children;
    expect(outer!.toolUseId).toBe(spawn('Outer Helper').toolCallId);
  });

  it('keeps Subagents that share a role under their own calls', async () => {
    const brain = emptyBrain();
    const row = (id: string, entry: Record<string, unknown>) => {
      mkdirSync(join(logOf(brain, id), '..'), { recursive: true });
      appendFileSync(logOf(brain, id), `${JSON.stringify(entry)}\n`);
    };
    const spawn = { name: 'invoke_subagent', args: { Role: '"Helper"' } };
    row('main', { step_index: 0, type: 'PLANNER_RESPONSE', model: 'm', tool_calls: [spawn, spawn] });
    for (const [index, id] of ['z', 'a'].entries()) {
      row('main', { step_index: index + 1, type: 'GENERIC', content: `Created the following subagent:\n{\n  "conversationId":  "${id}"\n}` });
      mkdirSync(join(descriptorOf(brain, 'main', id), '..'), { recursive: true });
      writeFileSync(descriptorOf(brain, 'main', id), JSON.stringify({ subagentDescriptor: { role: 'Helper' } }));
      row(id, { step_index: 0, type: 'PLANNER_RESPONSE', model: 'm', content: `from ${id}` });
    }
    const log = await read(logOf(brain, 'main'));
    const events = log.status === 'available' ? log.events.map((event) => event.payload as Record<string, any>) : [];
    const [first, second] = events.filter((payload) => payload.sessionUpdate === 'tool_call').map((payload) => payload.toolCallId);
    const lane = (id: string) => events.find((payload) => payload._meta?.claudeCode?.parentToolUseId === id)?.content.text.trim();
    expect([lane(first), lane(second)]).toEqual(['from z', 'from a']);
  });

  it('lists every file the Archive needs', async () => {
    const { root, files } = adapterFor('antigravity').transcript!.archive!;
    expect(root(logOf(BRAIN, TOOLS))).toBe(BRAIN);
    expect((await files(logOf(BRAIN, TOOLS))).toSorted()).toEqual(
      [logOf(BRAIN, TOOLS), descriptorOf(BRAIN, TOOLS, CHECKER), logOf(BRAIN, CHECKER)].toSorted(),
    );
    expect(await files(logOf(BRAIN, NESTED))).toHaveLength(5);
  });
});
