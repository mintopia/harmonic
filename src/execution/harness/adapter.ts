import type { AcpLogin, FindTurnError } from '../../acp/driver.js';
import type { ModelPrice } from '../../domain/pricing.js';
import type { ModelUsage } from '../../domain/usage.js';
import type { ParsedSession } from '../usage.js';
import type { TranscriptLogEvent } from './transcript.js';

export type { ModelUsage };

/** The per-run inputs a harness may need to build its spawn environment. */
export interface SpawnInput {
  model: string;
  /** The directory the run executes in (worktree path in worktree mode). */
  cwd: string;
  /** Operator override for the harness's session-log root (config). */
  sessionLogDir?: string | undefined;
  /** The `env` from the harness's own settings, without anything inherited from Harmonic's environment. */
  harnessEnv?: Readonly<Record<string, string>> | undefined;
  /**
   * True when no human is on the turn (autonomous task run), so a harness with
   * no ACP permission mode must be pushed into auto-approve some other way
   * (spawn env or `spawnArgs`). An operator-driven Conversation leaves this
   * unset so its permission prompts still surface.
   */
  unattended?: boolean | undefined;
}

/**
 * A live, incremental reader of one run's native session log. `sample()`
 * folds only the bytes appended since the previous call; `latest()` returns
 * that same folded result with no I/O. One reader per (run, session);
 * concurrent `sample()`s serialize.
 */
export interface SessionTailReader {
  /** Advance over newly-appended bytes and return the freshest parse; null
   *  until a log exists. Never throws — a mid-write file yields the last good
   *  parse. Concurrent calls are serialized onto one cursor. */
  sample(): Promise<ParsedSession | null>;
  /** The last parse `sample()` produced, with no I/O; null before the first. */
  latest(): ParsedSession | null;
}

/**
 * The per-Harness Usage source: how to read a per-model breakdown, either
 * straight off the ACP prompt result (codex) or out of the native session
 * log (claude). Aggregate totals come from the generic ACP
 * `usage` path unless `acpTotalsArePerTurn` is set or the Session has Subagents.
 */
export interface UsageCollector {
  /** Set when ACP totals cover one turn while the session log covers the whole Session, so totals must come from the log. */
  acpTotalsArePerTurn?: true;
  /** Discover the actual native transcript a Harness wrote for a Session.
   * Unlike {@link sessionLogFile}, this must not reconstruct a path from cwd. */
  resolveTranscriptPath?(input: { sessionLogDir?: string | undefined; sessionId: string }): Promise<string | null>;
  /**
   * Parse a session's native logs into rolled-up Usage plus its Process
   * Tree. Returns null when no log exists yet.
   */
  parse?(input: { sessionLogDir?: string | undefined; cwd: string; sessionId: string | null }): ParsedSession | null;
  /**
   * An incremental, async tailer for this harness's live session log. Absent
   * means the runner falls back to a whole-file `parse()` per tick
   * (`wholeFileReader`). `sessionId` is non-null here: the reader is created
   * only once a session exists.
   */
  createTailReader?(input: { sessionLogDir?: string | undefined; cwd: string; sessionId: string }): SessionTailReader;
  /**
   * Per-model usage read straight off the ACP prompt result, when the
   * harness reports it there (codex: `_meta.quota.model_usage`). Absent
   * or empty defers to the session log.
   */
  modelsFromPromptResult?(result: { usage?: Record<string, unknown>; _meta?: unknown }): Record<string, ModelUsage>;
  /**
   * Absolute path of a run's native session log, or null when it cannot
   * be derived. `sessionLogDir` is the operator override; the collector
   * supplies the harness's default root.
   */
  sessionLogFile(input: { sessionLogDir?: string | undefined; cwd: string; sessionId: string | null }): string | null;
  /**
   * Per-model token usage parsed from the session log at `file`.
   * `sessionId` disambiguates rows shared between runs (copilot's
   * `session-store.db` is a single store keyed by session id); harnesses
   * with per-session files ignore it.
   */
  modelsFromSessionLog(file: string, sessionId?: string | null): Record<string, ModelUsage>;
  /**
   * Harness-preferred tool name for a tool_call update payload; null
   * defers to the generic `title`/`kind` fields.
   */
  toolName(payload: unknown): string | null;
}

export interface TranscriptCollector {
  events(entry: unknown, firstId: number, parentToolUseId?: string): TranscriptLogEvent[];
  isDuplicateMessage?(entry: unknown, previousEntry: unknown): boolean;
  subagents?(rootPath: string): Promise<Array<{ path: string; parentToolUseId: string }>>;
  /**
   * For a harness whose transcripts share a basename or link to files outside
   * their own directory: `files` lists every file to archive, transcript
   * included, and each keeps its path relative to `root`.
   */
  archive?: { root(transcriptPath: string): string; files(transcriptPath: string): Promise<string[]> };
}

/** A provider the harness discovered from its current local configuration. */
export interface HarnessProvider {
  id: string;
  label: string;
  authed: boolean;
}

/** A model a harness discovered for one provider. */
export interface HarnessModel {
  id: string;
  label: string;
  price?: ModelPrice;
  contextWindow?: number;
}

/** Optional harness abilities that do not belong to the execution contract. */
export interface HarnessCapabilities {
  selectProvider(): Promise<HarnessProvider[]>;
  selectModel(providerId: string): Promise<HarnessModel[]>;
}

/**
 * Resolve an unattended ACP permission mode without selecting a stalling
 * ask-mode. An operator's configured mode wins when advertised; otherwise the
 * adapter default wins when advertised; otherwise the last declared mode wins.
 * Declare selectable modes from least to most permissive.
 */
export function resolveUnattendedPermissionMode({
  available,
  configured,
  permissionModes,
  defaultPermissionMode,
}: {
  available: readonly string[];
  configured?: string | undefined;
  permissionModes: Readonly<Record<string, string>>;
  defaultPermissionMode?: string | undefined;
}): string | undefined {
  const advertised = Object.keys(permissionModes);
  return [configured, defaultPermissionMode, ...advertised.reverse()].find(
    (mode): mode is string => mode !== undefined && available.includes(mode),
  );
}

/** Per-harness knowledge, keyed by HarnessId. */
export interface HarnessAdapter {
  /** Prefix used when this harness invokes one of Harmonic's prompt skills. */
  commandPrefix: '$' | '/';
  /** Native transcript parser and optional related transcript discovery. */
  transcript: TranscriptCollector | null;
  /**
   * Env overlay for the spawned harness process: model pinning and quirk
   * workarounds. Keys with `undefined` values override anything inherited
   * from Harmonic's own environment.
   */
  spawnEnv(input: SpawnInput): Record<string, string | undefined>;
  /** The ACP login for one spawn, from the harness's own settings `env`; absent when the harness logs in by itself. */
  login?(harnessEnv: Readonly<Record<string, string>>): AcpLogin;
  /** Recognises a failed turn the harness ends as a success; absent when it reports failures over ACP. */
  turnErrorFinder?(input: { sessionLogDir?: string | undefined }): FindTurnError;
  /** Extra command-line arguments for one spawn, appended after the configured harness args. */
  spawnArgs?(input: SpawnInput): string[];
  /**
   * ACP modelId to pin via `session/set_model` immediately after
   * `session/new`, for harnesses with no reliable spawn-time pin
   * (copilot). Absent when spawnEnv carries the pin instead.
   */
  sessionModelId?(model: string): string;
  /**
   * ACP `session/new` mcpServers entries granting the agent Harmonic's
   * MCP server under its Attempt Key; [] when the harness only gets the
   * env-var mechanism (HARMONIC_MCP_URL / HARMONIC_API_KEY).
   */
  mcpServers(input: { url: string; token: string }): unknown[];
  /** ACP mode ids and operator labels, declared from least to most permissive. */
  permissionModes?: Readonly<Record<string, string>>;
  /** The mode selected when the operator has not configured one. */
  defaultPermissionMode?: string;
  /**
   * Select an unattended ACP permission mode. The configured mode wins only
   * when ACP advertises it; otherwise the adapter default wins, then the most
   * permissive declared mode. Never select an ask-mode.
   */
  unattendedPermissionMode(available: readonly string[], configured?: string): string | undefined;
  /** Whether a missing unattended mode must stop an autonomous turn. */
  requiresUnattendedPermissionMode: boolean;
  /**
   * Produce a durable transcript for a stored session when the harness keeps
   * no native JSONL file (its history lives in its own store, read on demand).
   * Preferred over the file-based `transcript` reader when present. Returns null
   * when the session's transcript cannot be read.
   */
  exportTranscript?(input: { sessionId: string; cwd: string }): Promise<TranscriptLogEvent[] | null>;
  /** The harness's Usage Collector; null while it has none (ACP totals only). */
  usage: UsageCollector | null;
  /** Optional dynamic discovery abilities, absent when this harness has none. */
  capabilities?: HarnessCapabilities;
}

/**
 * The shared tail-reader shell: one cached parse, and `sample()`s serialized
 * onto a single promise chain so concurrent callers never fold the same bytes
 * twice. `doSample` receives the last good parse and returns it unchanged when
 * there is nothing new to read.
 */
export function serializedTailReader(
  doSample: (previous: ParsedSession | null) => Promise<ParsedSession | null>,
): SessionTailReader {
  let cached: ParsedSession | null = null;
  let inflight: Promise<ParsedSession | null> | null = null;
  const run = async (): Promise<ParsedSession | null> => {
    cached = await doSample(cached);
    return cached;
  };
  return {
    latest: () => cached,
    sample: () => {
      const next = (inflight ?? Promise.resolve(null)).then(run, run);
      inflight = next;
      return next;
    },
  };
}

/**
 * The fallback tail reader for a collector with no `createTailReader`: re-run
 * the whole-file `parse()` each `sample()` and cache it for `latest()`.
 */
export function wholeFileReader(
  collector: UsageCollector,
  input: { sessionLogDir?: string | undefined; cwd: string; sessionId: string },
): SessionTailReader {
  let cached: ParsedSession | null = null;
  return {
    sample: async () => {
      cached = collector.parse?.(input) ?? null;
      return cached;
    },
    latest: () => cached,
  };
}
