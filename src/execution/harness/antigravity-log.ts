import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { access, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { AcpMessage, FindTurnError } from '../../acp/driver.js';
import { orFallback, reportFailure, type FailureReport } from '../../error-handling.js';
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

interface PlannerResponse {
  model: string;
  usage: ModelUsage;
  thinking: string | null;
  content: string | null;
  toolCalls: ToolCall[];
}

interface AgentScan {
  models: Record<string, ModelUsage>;
  turns: UsageTurn[];
  contextTokens: number | null;
  lastTool: string | null;
  awaitingMessage: boolean;
  spawnCallByAgentId: Map<string, string>;
}

interface Descriptor {
  name: string;
  alive: boolean;
}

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

const stripOpeningQuote = (value: string): string => value.replace(/^"/, '');

/** Every logged argument is itself JSON-encoded, and long ones are truncated. */
const decodeArg = (value: unknown): unknown => (typeof value === 'string' ? (parseJson(value) ?? stripOpeningQuote(value)) : value);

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

function responseOf(row: Record<string, unknown> | null): PlannerResponse | null {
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
  private lastFoldedLine: string | null = null;
  readonly scan: AgentScan = { models: {}, turns: [], contextTokens: null, lastTool: null, awaitingMessage: false, spawnCallByAgentId: new Map() };
  private readonly spawnCalls = new Map<number, string>();

  fold(line: string): void {
    if (!line.trim() || line === this.lastFoldedLine) return;
    const row = asRecord(parseJson(line));
    if (!row) return;
    this.lastFoldedLine = line;
    const response = responseOf(row);
    this.scan.awaitingMessage = response !== null && response.toolCalls.length === 0;
    if (response) this.record(response, num(row.step_index));
    else this.recordSpawn(row);
  }

  private record({ model, usage, toolCalls }: PlannerResponse, step: number): void {
    const { scan } = this;
    addTokenCounts(scan.models, model, usage);
    scan.turns.push({ model, usage, tools: toolCalls.map((call) => call.name) });
    scan.contextTokens = usage.inputTokens + usage.cacheReadTokens;
    scan.lastTool = toolCalls.at(-1)?.name ?? scan.lastTool;
    // Results follow their response in call order, one step each.
    for (const [index, { localId, name }] of toolCalls.entries()) if (name === SPAWN_TOOL) this.spawnCalls.set(step + 1 + index, localId);
  }

  private recordSpawn(row: Record<string, unknown>): void {
    const localId = this.spawnCalls.get(num(row.step_index));
    const agentId = localId && typeof row.content === 'string' ? /"conversationId":\s*"([^"]+)"/.exec(row.content)?.[1] : undefined;
    if (localId && agentId) this.scan.spawnCallByAgentId.set(agentId, localId);
  }
}

function brainDir(sessionLogDir: string | undefined): string {
  if (!sessionLogDir) return join(homedir(), '.gemini', 'antigravity-cli', 'brain');
  return resolve(sessionLogDir.replace(/^~(?=\/|$)/, homedir()));
}

const logFile = (brain: string, id: string): string => join(brain, id, '.system_generated', 'logs', 'transcript.jsonl');
const descriptorDir = (brain: string, id: string): string => join(brain, id, '.system_generated', 'subagents');
const descriptorFile = (brain: string, agent: { id: string; parentId: string }): string => join(descriptorDir(brain, agent.parentId), `${agent.id}.json`);

function sessionOfLog(transcriptPath: string): { brain: string; id: string } {
  const session = dirname(dirname(dirname(transcriptPath)));
  return { brain: dirname(session), id: basename(session) };
}

const descriptorIds = (names: string[]): string[] => names.filter((name) => name.endsWith('.json')).map((name) => basename(name, '.json')).sort();

function parseDescriptor(raw: string): Descriptor {
  const record = asRecord(parseJson(raw));
  const { role, typeName } = asRecord(record?.subagentDescriptor) ?? {};
  return {
    name: text(role) ?? text(typeName) ?? 'subagent',
    alive: record?.state !== 'SUBAGENT_STATE_KILLED',
  };
}

const readFailure = (op: string, path: string): FailureReport => ({
  op: `harness.antigravity.${op}`,
  level: 'warn',
  notFoundIf: (err) => (err as NodeJS.ErrnoException | null)?.code === 'ENOENT',
  context: { path },
});

function readDescriptorSync(file: string): Descriptor {
  try {
    return parseDescriptor(readFileSync(file, 'utf8'));
  } catch (err) {
    reportFailure(err, readFailure('readDescriptor', file));
    return parseDescriptor('');
  }
}

const readDescriptor = async (file: string): Promise<Descriptor> =>
  parseDescriptor(await orFallback(() => readFile(file, 'utf8'), readFailure('readDescriptor', file), ''));

const rootAgent = (id: string): Agent => ({ id, parentId: null, descriptor: null });

function findAgentsSync(brain: string, rootId: string): Agent[] {
  const agents = new Map([[rootId, rootAgent(rootId)]]);
  let parents = [...agents.values()];
  while (parents.length > 0) {
    const children: Agent[] = [];
    for (const { id: parentId } of parents) {
      const dir = descriptorDir(brain, parentId);
      if (!existsSync(dir)) continue;
      for (const id of descriptorIds(readdirSync(dir))) {
        if (agents.has(id)) continue;
        const child = { id, parentId, descriptor: readDescriptorSync(descriptorFile(brain, { id, parentId })) };
        agents.set(id, child);
        children.push(child);
      }
    }
    parents = children;
  }
  return [...agents.values()];
}

async function findAgents(brain: string, rootId: string): Promise<Agent[]> {
  const agents = new Map([[rootId, rootAgent(rootId)]]);
  let parents = [...agents.values()];
  while (parents.length > 0) {
    const children: Agent[] = [];
    await forEachYielding(parents, async ({ id: parentId }) => {
      const dir = descriptorDir(brain, parentId);
      const names = await orFallback(() => readdir(dir), readFailure('listSubagents', dir), []);
      for (const id of descriptorIds(names)) {
        if (agents.has(id)) continue;
        const child = { id, parentId, descriptor: await readDescriptor(descriptorFile(brain, { id, parentId })) };
        agents.set(id, child);
        children.push(child);
      }
    });
    parents = children;
  }
  return [...agents.values()];
}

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

function laneByAgentId(agents: ScannedAgent[]): Map<string, string> {
  const scans = new Map(agents.map((agent) => [agent.id, agent.scan]));
  const lanes = new Map<string, string>();
  for (const { id, parentId } of agents) {
    if (parentId === null) continue;
    const localId = scans.get(parentId)?.spawnCallByAgentId.get(id);
    lanes.set(id, localId ? callId(lanes.get(parentId) ?? ROOT_LANE, localId) : id);
  }
  return lanes;
}

function buildSession(rootId: string, agents: ScannedAgent[]): ParsedSession {
  const lanes = laneByAgentId(agents);
  const node = ({ id, descriptor, scan }: ScannedAgent, depth: number): ProcessNode => {
    const children = agents.filter((agent) => agent.parentId === id).map((child) => node(child, depth + 1));
    const working = descriptor === null || (descriptor.alive && !scan.awaitingMessage) || children.some((child) => child.status === 'active');
    return {
      id,
      name: descriptor?.name ?? 'root',
      model: dominantModel(scan.models) ?? 'unknown',
      usage: foldModels(scan.models),
      contextTokens: scan.contextTokens,
      lastTool: scan.lastTool,
      status: working ? 'active' : 'inactive',
      depth,
      toolUseId: lanes.get(id) ?? null,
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

const ERROR_REPLY_PREFIX = '⚠ agent executor error:';
const REPLY_LOG_TIMEOUT_MS = 2_000;
const REPLY_LOG_POLL_MS = 100;

/** Real replies are logged under the step their ACP message id names; Antigravity's own error reports are not logged. */
function isLoggedReply(line: string, message: AcpMessage): boolean {
  const row = asRecord(parseJson(line));
  const response = responseOf(row);
  if (!row || !response) return false;
  const step = /^step-(\d+)$/.exec(message.id ?? '')?.[1];
  return step === undefined ? response.content?.trim() === message.text.trim() : row.step_index === Number(step);
}

class LoggedReplySearch implements LineAccumulator {
  found = false;

  constructor(private readonly message: AcpMessage) {}

  fold(line: string): void {
    this.found ||= isLoggedReply(line, this.message);
  }
}

/** Waits briefly for the log, which may be written just after the turn ends. */
async function replyWasLogged(file: string, message: AcpMessage): Promise<boolean> {
  const cursor = new LineCursor(file, () => new LoggedReplySearch(message));
  const deadline = Date.now() + REPLY_LOG_TIMEOUT_MS;
  for (;;) {
    await cursor.advance();
    if (cursor.acc.found) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((done) => setTimeout(done, REPLY_LOG_POLL_MS));
  }
}

export const antigravityTurnErrorFinder = ({ sessionLogDir }: { sessionLogDir?: string | undefined }): FindTurnError =>
  async ({ sessionId, lastMessage }) => {
    const reason = lastMessage.text.trim();
    if (!reason.startsWith(ERROR_REPLY_PREFIX)) return null;
    const logged = isTraversalSafeSegment(sessionId) && (await replyWasLogged(logFile(brainDir(sessionLogDir), sessionId), lastMessage));
    return logged ? null : reason;
  };

const TARGET_ARGS = ['CommandLine', 'Path', 'Role', 'ToolName', 'Message', 'Name', 'Action'];

function toolTitle({ name, args }: ToolCall): string {
  const target = TARGET_ARGS.map((key) => args[key]).find((value): value is string => typeof value === 'string' && value !== '');
  return target ? `${name} ${oneLine(target)}` : name;
}

const MESSAGE_SEPARATOR = '\n\n';

const completeMessageChunk = (sessionUpdate: string, message: string | null): Record<string, unknown>[] =>
  message ? [{ sessionUpdate, content: { type: 'text', text: message.trimEnd() + MESSAGE_SEPARATOR } }] : [];

function transcriptEvents(entry: unknown, firstId: number, parentToolUseId?: string): TranscriptLogEvent[] {
  const row = asRecord(entry);
  const response = responseOf(row);
  if (!row || !response) return [];
  const lane = parentToolUseId ? { parentToolUseId } : {};
  const laneMeta = parentToolUseId ? { _meta: { claudeCode: lane } } : {};
  const updates = [
    ...[...completeMessageChunk('agent_thought_chunk', response.thinking), ...completeMessageChunk('agent_message_chunk', response.content)].map((update) => ({ ...update, ...laneMeta })),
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
    const { brain, id } = sessionOfLog(transcriptPath);
    const lanes = laneByAgentId(await new SessionCursor(brain, id).advance());
    return [...lanes].map(([agentId, parentToolUseId]) => ({ path: logFile(brain, agentId), parentToolUseId }));
  },
  archive: {
    root: (transcriptPath) => sessionOfLog(transcriptPath).brain,
    async files(transcriptPath) {
      const { brain, id } = sessionOfLog(transcriptPath);
      const agents = await findAgents(brain, id);
      return agents.flatMap((agent) => [
        ...(agent.parentId === null ? [] : [descriptorFile(brain, { id: agent.id, parentId: agent.parentId })]),
        logFile(brain, agent.id),
      ]);
    },
  },
};
