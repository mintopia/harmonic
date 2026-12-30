import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { basename, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { parseBlockedByField } from './relationships.js';
import type { TrackerKind } from './kind.js';
import { type Ticket, type TicketRef, type TicketState, type WritableTrackerAdapter } from './adapter.js';
import { type TrackerRef, trackerRef } from './ref.js';

/** A `**Status:**` word that means the ticket is done. */
const CLOSED_STATUS = /\b(done|closed|complete|completed|merged|shipped)\b/i;
/** A `**Status:**` word that explicitly means open; authoritative over the ticked-boxes heuristic so `reopen` is never silently overridden. Work-queue states like `ready-for-agent` are not open markers. */
const OPEN_STATUS = /\b(open|reopened)\b/i;
const STATUS_FIELD = /^\s*\*\*Status:\*\*\s*.*$/im;

/** The reserved local id for a feature's `spec.md` Map. Issue filenames start at `01`, so `0` never collides. */
const SPEC_ID = 0;

/** Per-feature id namespace: ids are `base + <local NN>`, base a distinct multiple of STRIDE derived from the feature dir's name, not its sorted position. */
const STRIDE = 10000;

/** Resolves a feature slug to its stable id index; its base is `index * STRIDE`. Absent, the adapter falls back to sorted position. */
export type FeatureIndex = (slug: string) => Promise<number>;

async function assignBases(scopes: Scope[], featureIndex?: FeatureIndex): Promise<number[]> {
  if (scopes.length === 1 && scopes[0]!.slug === '') return [0];
  const bases: number[] = [];
  for (let i = 0; i < scopes.length; i++) {
    bases.push((featureIndex ? await featureIndex(scopes[i]!.slug) : i) * STRIDE);
  }
  return bases;
}

/**
 * The local-markdown Tracker Adapter — reads tickets in the **mattpocock**
 * format (`/to-tickets`, `/to-spec`): one `<NN>-<slug>.md` file per ticket, no
 * frontmatter, prose fields the skills write.
 *
 * ```markdown
 * # 03 — Ticket title
 *
 * **What to build:** the end-to-end behaviour, from the user's perspective.
 *
 * **Blocked by:** 01, 02   (or "None — can start immediately")
 *
 * **Status:** ready-for-agent
 *
 * - [ ] Acceptance criterion
 * ```
 *
 * - **Ids come from the filename prefix** (`03-foo.md` → 3); files with no
 *   leading integer aren't tickets and are skipped. Numbers are ticket-local, so
 *   the `**Blocked by:** 01, 02` prose resolves directly against them.
 * - **Layout.** `Path:` names the ticket root (default `.scratch`). Tickets are
 *   read from `<root>/issues/`, else `<root>` directly, else every feature dir
 *   `<root>/<slug>/issues/`. Coexisting feature specs all show at once, each in
 *   its own id namespace (see {@link STRIDE}) — no `Path:` needed. Each feature's
 *   sibling `spec.md` is surfaced as a wayfinder **Map** (`isMap`); that feature's
 *   issues `parent` onto it, so the board rolls each spec's tickets up under it.
 * - **Writes.** The format carries no assignee, so `claim`/`release` remain
 *   local-only. `close` and `reopen` update the `**Status:**` field of the
 *   ticket or `spec.md`, which keeps lifecycle transitions portable with GitHub and GitLab.
 */
export function localMarkdownAdapter(
  dir: string,
  opts: { featureIndex?: FeatureIndex } = {},
): WritableTrackerAdapter {
  return {
    name: 'local-markdown',
    persistsInWorkingTree: true,

    async identify() {
      return 'local files';
    },

    async scan() {
      return synthesise(await parseAll(dir, opts.featureIndex));
    },

    async readTicket(ref: TicketRef) {
      const found = (await synthesise(await parseAll(dir, opts.featureIndex))).find((t) => t.ref === ref.ref);
      if (!found) throw new Error(`local-markdown: no ticket #${ref.ref} under ${dir}`);
      return found;
    },

    async claim() {},
    async release() {},
    async close(ticket) {
      return { changedPaths: [await writeStatus(dir, ticket.ref, 'closed', opts.featureIndex)] };
    },
    async reopen(ticket) {
      return { changedPaths: [await writeStatus(dir, ticket.ref, 'open', opts.featureIndex)] };
    },

  };
}

/** Persist one lifecycle state through the adapter-owned Status field; returns the ticket file's absolute path so the caller can commit it. */
async function writeStatus(root: string, ticketNumber: TrackerRef, status: string, featureIndex?: FeatureIndex): Promise<string> {
  const ticket = (await parseAll(root, featureIndex)).find((parsed) => trackerRef(parsed.id) === ticketNumber);
  if (!ticket) throw new Error(`local-markdown: no ticket #${ticketNumber} under ${root}`);
  const raw = await readFile(ticket.path, 'utf8');
  const field = `**Status:** ${status}`;
  const updated = STATUS_FIELD.test(raw)
    ? raw.replace(STATUS_FIELD, field)
    : `${raw}${raw.endsWith('\n') ? '\n' : '\n\n'}${field}\n`;
  await writeFile(ticket.path, updated, 'utf8');
  return ticket.path;
}

const idOf = (name: string): number => parseInt(name, 10);

/** `03-apps-workloads.md` → "apps workloads" — the title fallback when a file has no `# NN — …` heading. */
const slugTitle = (path: string): string =>
  basename(path, '.md')
    .replace(/^\d+[-_.]?/, '')
    .replace(/[-_]/g, ' ')
    .trim();

/** The `.md` files under `d` whose name starts with an integer, or `[]` if `d` isn't readable. */
async function ticketNames(d: string): Promise<string[]> {
  try {
    return (await readdir(d)).filter((n) => n.endsWith('.md') && /^\d+/.test(n));
  } catch {
    // A scope directory not existing means "no tickets here", not a failure.
    return [];
  }
}

/** One feature's dirs: where its `issues/` live and where its `spec.md` sits (its parent). `slug` (the feature dir name; empty for the single-feature layout) seeds its stable id base. */
interface Scope {
  slug: string;
  issuesDir: string;
  specDir: string;
}

async function resolveScopes(root: string): Promise<Scope[]> {
  const nested = join(root, 'issues');
  if ((await ticketNames(nested)).length) return [{ slug: '', issuesDir: nested, specDir: root }];
  if ((await ticketNames(root)).length) return [{ slug: '', issuesDir: root, specDir: root }];

  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    // Missing tracker root means "no scopes configured yet", not a failure.
    return [];
  }
  const scopes: Scope[] = [];
  for (const e of entries.sort()) {
    const cand = join(root, e, 'issues');
    if ((await ticketNames(cand)).length) scopes.push({ slug: e, issuesDir: cand, specDir: join(root, e) });
  }
  return scopes;
}

interface Parsed {
  id: number;
  path: string;
  title: string;
  state: TicketState;
  labels: string[];
  body: string;
  blockedBy: number[];
  parent: number | null;
  isMap: boolean;
  createdAt: string;
  closedAt: string | null;
}

async function parseAll(root: string, featureIndex?: FeatureIndex): Promise<Parsed[]> {
  const scopes = await resolveScopes(root);
  const bases = await assignBases(scopes, featureIndex);
  const perScope = await Promise.all(scopes.map((scope, i) => parseScope(scope, bases[i]!)));
  return perScope.flat();
}

/** Parse one feature scope, offsetting every local id by `base` so it stays unique across features. */
async function parseScope({ issuesDir, specDir }: Scope, base: number): Promise<Parsed[]> {
  const spec = await parseSpec(join(specDir, 'spec.md'), base);
  const parent = spec ? spec.id : null;

  const names = await ticketNames(issuesDir);
  const issues = await Promise.all(
    names.map(async (name) => {
      const path = join(issuesDir, name);
      const [raw, mtime] = await Promise.all([
        readFile(path, 'utf8'),
        stat(path).then((s) => s.mtime.toISOString()),
      ]);
      return parse(raw, base + idOf(name), path, mtime, parent, base);
    }),
  );
  return spec ? [spec, ...issues] : issues;
}

/** The heading text of `# …`, with an optional `NN —` prefix stripped; slug fallback. */
function headingTitle(raw: string, path: string): { heading: string; title: string } {
  const heading = raw.split('\n').find((l) => /^#\s+/.test(l)) ?? '';
  const title = heading.match(/^#\s+(?:\d+\s*[—–-]\s*)?(.+?)\s*$/)?.[1]?.trim() || slugTitle(path);
  return { heading, title };
}

const stripHeading = (raw: string, heading: string): string =>
  (heading ? raw.slice(raw.indexOf(heading) + heading.length) : raw).trim();

const statusField = (raw: string): string => raw.match(/^\s*\*\*Status:\*\*\s*(.+?)\s*$/im)?.[1]?.trim() ?? '';

/** `**Status:**` / `**Blocked by:**` are the skills' literal field markers; a body reusing them mis-parses. */
function parse(raw: string, id: number, path: string, mtime: string, parent: number | null, base: number): Parsed {
  const { heading, title } = headingTitle(raw, path);

  const status = statusField(raw);
  const boxes = [...raw.matchAll(/^[ \t]*[-*]\s+\[([ xX])\]/gm)];
  const allChecked = boxes.length > 0 && boxes.every((m) => m[1] !== ' ');
  const state: TicketState = CLOSED_STATUS.test(status)
    ? 'closed'
    : OPEN_STATUS.test(status)
      ? 'open'
      : allChecked
        ? 'closed'
        : 'open';

  const blockedBy = parseBlockedByField(raw).map((n) => base + n);

  return {
    id,
    path,
    title,
    state,
    labels: status ? [status] : [],
    body: stripHeading(raw, heading),
    blockedBy,
    parent,
    isMap: false,
    createdAt: mtime,
    closedAt: state === 'closed' ? mtime : null,
  };
}

/** The feature's `spec.md`, surfaced as its wayfinder Map (local id {@link SPEC_ID}, offset by `base`). Null if there is no spec. */
async function parseSpec(path: string, base: number): Promise<Parsed | null> {
  let raw: string;
  let mtime: string;
  try {
    raw = await readFile(path, 'utf8');
    mtime = (await stat(path)).mtime.toISOString();
  } catch {
    // spec.md is optional per feature; its absence means "no Map", not a failure.
    return null;
  }
  const { heading, title } = headingTitle(raw, path);
  const state: TicketState = CLOSED_STATUS.test(statusField(raw)) ? 'closed' : 'open';
  return {
    id: base + SPEC_ID,
    path,
    title: title.replace(/^spec:\s*/i, ''),
    state,
    labels: [],
    body: stripHeading(raw, heading),
    blockedBy: [],
    parent: null,
    isMap: true,
    createdAt: mtime,
    closedAt: state === 'closed' ? mtime : null,
  };
}

function synthesise(files: Parsed[]): Ticket[] {
  const byId = new Map(files.map((f) => [f.id, f]));
  const ref = (id: number): TicketRef | null => {
    const f = byId.get(id);
    return f ? { ref: trackerRef(f.id), title: f.title, state: f.state } : null;
  };
  const blockedBy = new Map<number, Set<number>>(
    files.map((f) => [f.id, new Set(f.blockedBy.filter((b) => byId.has(b)))]),
  );
  const blocking = new Map<number, Set<number>>(files.map((f) => [f.id, new Set<number>()]));
  for (const f of files) for (const b of f.blockedBy) blocking.get(b)?.add(f.id);
  const refs = (ids: Set<number>): TicketRef[] => [...ids].map(ref).filter((r): r is TicketRef => r !== null);

  return files.map((f) => ({
    ref: trackerRef(f.id),
    title: f.title,
    state: f.state,
    body: f.body,
    createdAt: f.createdAt,
    closedAt: f.closedAt,
    labels: f.labels,
    assignees: [],
    parent: f.parent !== null && byId.has(f.parent) ? trackerRef(f.parent) : null,
    blockedBy: refs(blockedBy.get(f.id)!),
    blocking: refs(blocking.get(f.id)!),
    isMap: f.isMap,
    url: pathToFileURL(f.path).href,
  }));
}

export const localMarkdownKind: TrackerKind<{ path: string }> = {
  id: 'local-markdown',
  label: 'Local Markdown',
  settings: z.object({ path: z.string().min(1).default('.scratch').meta({ title: 'Folder', description: 'The folder in the repository that holds the Markdown tickets.' }) }).strict(),
  secretNames: [],
  capabilities: { close: true, reopen: true, claim: false, transition: false, epicSources: ['spec'] },
  formatRef: (ref) => `#${ref}`,
  fromDeclaration: (doc) => ({ path: doc.match(/^\s*Path:\s*(.+?)\s*$/im)?.[1] }),
  create: ({ settings, repoRoot, featureIndex }) =>
    localMarkdownAdapter(isAbsolute(settings.path) ? settings.path : join(repoRoot, settings.path), {
      ...(featureIndex && { featureIndex }),
    }),
};
