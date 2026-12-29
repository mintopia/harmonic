import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { access, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { forEachYielding } from '../../reliability/yield.js';
import { dominantModel, foldModels, usageFromModels, type ParsedSession, type ProcessNode, type UsageTurn } from '../usage.js';
import { serializedTailReader, type ModelUsage, type SessionTailReader, type TranscriptCollector, type UsageCollector } from './adapter.js';
import { LineCursor, type LineAccumulator } from './incremental-log.js';
import { addTokenCounts, mergeModelUsage, num } from './model-usage.js';
import { isTraversalSafeSegment } from './session-files.js';
import { asRecord, oneLine, timestamp, type TranscriptLogEvent } from './transcript.js';

const SPAWN_TOOL = 'invoke_subagent';

interface ToolCall {
  /** Unique within its agent's log only; the log records no call ids. */
  localId: string;
  name: string;
  args: Record<string, unknown>;
}

/** One `PLANNER_RESPONSE` row: a single model response. */
interface Response {
  model: string;
  usage: ModelUsage;
  thinking: string | null;
  content: string | null;
  toolCalls: ToolCall[];
}

interface Spawn {
  localId: string;
  role: string | null;
}

interface AgentScan {
  models: Record<string, ModelUsage>;
  turns: UsageTurn[];
  contextTokens: number | null;
  lastTool: string | null;
  /** True once the last row is a response that called no tool: nothing is left to run until a message arrives. */
  idle: boolean;
  spawns: Spawn[];
}

interface Descriptor {
  name: string;
  role: string | null;
  alive: boolean;
}

/** One agent of a Session: the root (no descriptor) or a Subagent at any depth. */
interface Agent {
  id: string;
  parentId: string | null;
  descriptor: Descriptor | null;
}

interface ScannedAgent extends Agent {
  scan: AgentScan;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    // Expected for a half-written row or descriptor, and for truncated arguments.
    return undefined;
  }
}

/** Every logged argument is itself JSON-encoded; a truncated one no longer parses and stays raw. */
const decodeArg = (value: unknown): unknown => (typeof value === 'string' ? (parseJson(value) ?? value.replace(/^"/, '')) : value);

function toolCallsOf(row: Record<string, unknown>): ToolCall[] {
  if (!Array.isArray(row.tool_calls)) return [];
  return row.tool_calls.flatMap((value: unknown, index) => {
    const call = asRecord(value);
    const name = text(call?.name);
    if (!call || !name) return [];
    const args = Object.fromEntries(Object.entries(asRecord(call.args) ?? {}).map(([key, arg]) => [key, decodeArg(arg)]));
    return [{ localId: `${String(row.step_index)}.${index}`, name, args }];
  });
}

function responseOf(row: Record<string, unknown> | null): Response | null {
  if (row?.type !== 'PLANNER_RESPONSE') return null;
  return {
    model: text(row.model) ?? 'unknown',
    usage: {
      inputTokens: num(row.input_tokens),
      outputTokens: num(row.output_tokens),
      cacheReadTokens: num(row.cache_read_tokens),
      cacheWriteTokens: 0,
    },
    thinking: text(row.thinking),
    content: text(row.content),
    toolCalls: toolCallsOf(row),
  };
}

class AgentAcc implements LineAccumulator {
  private lastLine: string | null = null;
  readonly scan: AgentScan = { models: {}, turns: [], contextTokens: null, lastTool: null, idle: false, spawns: [] };

  fold(line: string): void {
    // LineCursor folds a complete last row again once its newline arrives.
    if (!line.trim() || line === this.lastLine) return;
    const row = asRecord(parseJson(line));
    if (!row) return;
    this.lastLine = line;
    const response = responseOf(row);
    this.scan.idle = response !== null && response.toolCalls.length === 0;
    if (response) this.record(response);
  }

  private record({ model, usage, toolCalls }: Response): void {
    const { scan } = this;
    addTokenCounts(scan.models, model, usage);
    scan.turns.push({ model, usage, tools: toolCalls.map((call) => call.name) });
    scan.contextTokens = usage.inputTokens + usage.cacheReadTokens;
    scan.lastTool = toolCalls.at(-1)?.name ?? scan.lastTool;
    for (const { localId, name, args } of toolCalls) if (name === SPAWN_TOOL) scan.spawns.push({ localId, role: text(args.Role) });
  }
}

function brainDir(sessionLogDir: string | undefined): string {
  if (!sessionLogDir) return join(homedir(), '.gemini', 'antigravity-cli', 'brain');
  return resolve(sessionLogDir.replace(/^~(?=\/|$)/, homedir()));
}

const logFile = (brain: string, id: string): string => join(brain, id, '.system_generated', 'logs', 'transcript.jsonl');
const descriptorDir = (brain: string, id: string): string => join(brain, id, '.system_generated', 'subagents');
const descriptorFile = (brain: string, agent: { id: string; parentId: string }): string => join(descriptorDir(brain, agent.parentId), `${agent.id}.json`);

/** The brain directory and Session id a log path belongs to; the inverse of {@link logFile}. */
function locate(transcriptPath: string): { brain: string; id: string } {
  const session = dirname(dirname(dirname(transcriptPath)));
  return { brain: dirname(session), id: basename(session) };
}

const descriptorIds = (names: string[]): string[] => names.filter((name) => name.endsWith('.json')).map((name) => basename(name, '.json')).sort();

function parseDescriptor(raw: string): Descriptor {
  const record = asRecord(parseJson(raw));
  const { role, typeName } = asRecord(record?.subagentDescriptor) ?? {};
  return {
    name: text(role) ?? text(typeName) ?? 'subagent',
    role: text(role),
    alive: record?.state !== 'SUBAGENT_STATE_KILLED',
  };
}

const rootAgent = (id: string): Agent => ({ id, parentId: null, descriptor: null });

/** Every agent of a Session, parents first. `agents` grows while it is walked, and ids are unique, so a descriptor loop ends. */
function findAgentsSync(brain: string, rootId: string): Agent[] {
  const agents = new Map([[rootId, rootAgent(rootId)]]);
  for (const { id: parentId } of agents.values()) {
    const dir = descriptorDir(brain, parentId);
    if (!existsSync(dir)) continue;
    for (const id of descriptorIds(readdirSync(dir))) {
      if (!agents.has(id)) agents.set(id, { id, parentId, descriptor: parseDescriptor(readFileSync(descriptorFile(brain, { id, parentId }), 'utf8')) });
    }
  }
  return [...agents.values()];
}

async function findAgents(brain: string, rootId: string): Promise<Agent[]> {
  const agents = new Map([[rootId, rootAgent(rootId)]]);
  await forEachYielding(agents.values(), async ({ id: parentId }) => {
    // No directory until the agent spawns its first Subagent.
    const names = await readdir(descriptorDir(brain, parentId)).catch(() => []);
    for (const id of descriptorIds(names)) {
      if (agents.has(id)) continue;
      const raw = await readFile(descriptorFile(brain, { id, parentId }), 'utf8').catch(() => '');
      agents.set(id, { id, parentId, descriptor: parseDescriptor(raw) });
    }
  });
  return [...agents.values()];
}

/** Reads a Session's logs incrementally: each `advance` folds only the bytes added since the last. */
class SessionCursor {
  private readonly cursors = new Map<string, LineCursor<AgentAcc>>();

  constructor(
    private readonly brain: string,
    private readonly rootId: string,
  ) {}

  async advance(): Promise<ScannedAgent[]> {
    const scanned: ScannedAgent[] = [];
    await forEachYielding(await findAgents(this.brain, this.rootId), async (agent) => {
      const cursor = this.cursors.get(agent.id) ?? new LineCursor(logFile(this.brain, agent.id), () => new AgentAcc());
      this.cursors.set(agent.id, cursor);
      await cursor.advance();
      scanned.push({ ...agent, scan: cursor.acc.scan });
    });
    return scanned;
  }
}

const callId = (lane: string, localId: string): string => `${lane}/${localId}`;
const ROOT_LANE = 'agy';

/**
 * The tool call that spawned each Subagent, by Subagent id. The descriptor's
 * `spawnStepIndex` is the same for every Subagent spawned in parallel, so the
 * role joins them; one that matches no call keeps its own id.
 */
function spawnCallIds(agents: ScannedAgent[]): Map<string, string> {
  const unclaimed = new Map(agents.map((agent) => [agent.id, [...agent.scan.spawns]]));
  const lanes = new Map<string, string>();
  for (const { id, parentId, descriptor } of agents) {
    if (parentId === null) continue;
    const spawns = unclaimed.get(parentId) ?? [];
    const match = descriptor?.role ? spawns.findIndex((spawn) => spawn.role === descriptor.role) : -1;
    const [spawn] = match >= 0 ? spawns.splice(match, 1) : [];
    lanes.set(id, spawn ? callId(lanes.get(parentId) ?? ROOT_LANE, spawn.localId) : id);
  }
  return lanes;
}

function buildSession(rootId: string, agents: ScannedAgent[]): ParsedSession {
  const calls = spawnCallIds(agents);
  const node = ({ id, descriptor, scan }: ScannedAgent, depth: number): ProcessNode => {
    const children = agents.filter((agent) => agent.parentId === id).map((child) => node(child, depth + 1));
    const working = descriptor === null || (descriptor.alive && !scan.idle) || children.some((child) => child.status === 'active');
    return {
      id,
      name: descriptor?.name ?? 'root',
      model: dominantModel(scan.models) ?? 'unknown',
      usage: foldModels(scan.models),
      contextTokens: scan.contextTokens,
      lastTool: scan.lastTool,
      status: working ? 'active' : 'inactive',
      depth,
      toolUseId: calls.get(id) ?? null,
      children,
    };
  };
  const root = agents.find((agent) => agent.id === rootId);
  if (!root) throw new Error(`Missing Antigravity root log ${rootId}`);
  return {
    usage: usageFromModels(mergeModelUsage(agents.map((agent) => agent.scan.models))),
    tree: node(root, 0),
    turns: agents.flatMap((agent) => agent.scan.turns),
  };
}

function scanLogSync(file: string): AgentScan {
  const acc = new AgentAcc();
  if (existsSync(file)) for (const line of readFileSync(file, 'utf8').split('\n')) acc.fold(line);
  return acc.scan;
}

function antigravityTailReader({ sessionLogDir, sessionId }: { sessionLogDir?: string | undefined; sessionId: string }): SessionTailReader {
  const brain = brainDir(sessionLogDir);
  const session = isTraversalSafeSegment(sessionId) ? new SessionCursor(brain, sessionId) : null;
  return serializedTailReader(async (previous) => {
    if (!session || !existsSync(logFile(brain, sessionId))) return previous;
    return buildSession(sessionId, await session.advance());
  });
}

export const antigravityUsage: UsageCollector = {
  acpTotalsArePerTurn: true,
  async resolveTranscriptPath({ sessionLogDir, sessionId }) {
    if (!isTraversalSafeSegment(sessionId)) return null;
    const file = logFile(brainDir(sessionLogDir), sessionId);
    return access(file).then(() => file, () => null);
  },
  parse({ sessionLogDir, sessionId }) {
    if (!sessionId || !isTraversalSafeSegment(sessionId)) return null;
    const brain = brainDir(sessionLogDir);
    if (!existsSync(logFile(brain, sessionId))) return null;
    return buildSession(sessionId, findAgentsSync(brain, sessionId).map((agent) => ({ ...agent, scan: scanLogSync(logFile(brain, agent.id)) })));
  },
  createTailReader: antigravityTailReader,
  sessionLogFile({ sessionLogDir, sessionId }) {
    return sessionId && isTraversalSafeSegment(sessionId) ? logFile(brainDir(sessionLogDir), sessionId) : null;
  },
  modelsFromSessionLog: (file) => scanLogSync(file).models,
  toolName: (payload) => text(asRecord(payload)?.name),
};

const TARGET_ARGS = ['CommandLine', 'Path', 'Role', 'ToolName', 'Message', 'Name', 'Action'];

function toolTitle({ name, args }: ToolCall): string {
  const target = TARGET_ARGS.map((key) => args[key]).find((value): value is string => typeof value === 'string' && value !== '');
  return target ? `${name} ${oneLine(target)}` : name;
}

const chunk = (sessionUpdate: string, value: string | null): Record<string, unknown>[] =>
  // Replies in a row have no tool call between them; the blank line keeps them apart when chunks are joined.
  value ? [{ sessionUpdate, content: { type: 'text', text: `${value.trimEnd()}\n\n` } }] : [];

function transcriptEvents(entry: unknown, firstId: number, parentToolUseId?: string): TranscriptLogEvent[] {
  const row = asRecord(entry);
  const response = responseOf(row);
  if (!row || !response) return [];
  const lane = parentToolUseId ? { parentToolUseId } : {};
  const laneMeta = parentToolUseId ? { _meta: { claudeCode: lane } } : {};
  const updates = [
    ...[...chunk('agent_thought_chunk', response.thinking), ...chunk('agent_message_chunk', response.content)].map((update) => ({ ...update, ...laneMeta })),
    ...response.toolCalls.map((call) => ({
      sessionUpdate: 'tool_call',
      toolCallId: callId(parentToolUseId ?? ROOT_LANE, call.localId),
      title: toolTitle(call),
      status: 'completed',
      _meta: { claudeCode: { toolName: call.name, ...lane } },
    })),
  ];
  const ts = timestamp(row.created_at);
  return updates.map((payload, index) => ({ id: firstId + index, seq: firstId + index, ts, type: 'session_update', payload }));
}

export const antigravityTranscript: TranscriptCollector = {
  events: transcriptEvents,
  async subagents(transcriptPath) {
    const { brain, id } = locate(transcriptPath);
    const calls = spawnCallIds(await new SessionCursor(brain, id).advance());
    return [...calls].map(([agentId, parentToolUseId]) => ({ path: logFile(brain, agentId), parentToolUseId }));
  },
  archive: {
    root: (transcriptPath) => locate(transcriptPath).brain,
    async files(transcriptPath) {
      const { brain, id } = locate(transcriptPath);
      const agents = await findAgents(brain, id);
      return agents.flatMap((agent) => [
        ...(agent.parentId === null ? [] : [descriptorFile(brain, { id: agent.id, parentId: agent.parentId })]),
        logFile(brain, agent.id),
      ]);
    },
  },
};
