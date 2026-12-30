import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { logger } from '../src/logger.js';
import { resolveTracker, resolveTrackerAdapter, trackerRef } from '../src/tracker/adapter.js';
import { githubAdapter, type GhRunner } from '../src/tracker/github.js';
import { gitlabAdapter, GlabError, type GlabRunner } from '../src/tracker/gitlab.js';
import { localMarkdownAdapter } from '../src/tracker/local-markdown.js';

const issue29 = {
  number: 29,
  title: 'Tracker Adapter interface + GitHub adapter',
  state: 'OPEN',
  body: 'Blocked by: nothing native here',
  createdAt: '2026-08-06T10:00:00Z',
  closedAt: null,
  labels: [{ name: 'ready-for-agent' }, { name: 'wayfinder:map' }],
  assignees: [],
  parent: { number: 19, title: 'Wayfinder', state: 'OPEN' },
  blockedBy: { nodes: [], totalCount: 0 },
  blocking: {
    nodes: [{ number: 30, title: 'Mirror tracker issues', state: 'OPEN' }],
    totalCount: 1,
  },
  url: 'https://github.com/mintopia/harmonic/issues/29',
};

function fakeGh() {
  const calls: string[][] = [];
  const run: GhRunner = async (args) => {
    calls.push(args);
    if (args[0] === 'issue' && args[1] === 'list') return JSON.stringify([issue29]);
    if (args[0] === 'issue' && args[1] === 'view') return JSON.stringify(issue29);
    return '';
  };
  return { run, calls };
}

describe('github tracker adapter', () => {
  it('scan normalises the native fields incl. url + directional edges', async () => {
    const { run } = fakeGh();
    const t = (await githubAdapter('/repo', run).scan())[0]!;
    expect(t).toMatchObject({
      ref: '29',
      state: 'open',
      url: 'https://github.com/mintopia/harmonic/issues/29',
      parent: '19',
      isMap: true,
      labels: ['ready-for-agent', 'wayfinder:map'],
      assignees: [],
    });
    expect(t.blocking).toEqual([{ ref: '30', title: 'Mirror tracker issues', state: 'open' }]);
    expect(t.blockedBy).toEqual([]);
  });

  it('scan requests open issues only and advertises it', async () => {
    const { run, calls } = fakeGh();
    const adapter = githubAdapter('/repo', run);
    await adapter.scan();
    const list = calls.find((c) => c[1] === 'list')!;
    expect(list[list.indexOf('--state') + 1]).toBe('open');
    expect(adapter.scansOpenOnly).toBe(true);
  });

  it('readTicket reads one fresh issue by number', async () => {
    const { run, calls } = fakeGh();
    const t = await githubAdapter('/repo', run).readTicket({ ref: trackerRef(29), title: '', state: 'open' });
    expect(t.ref).toBe('29');
    expect(calls).toContainEqual(['issue', 'view', '29', '--json', expect.any(String)]);
  });

  it('never requests comments, and readState asks gh for number,state only', async () => {
    const { run, calls } = fakeGh();
    const adapter = githubAdapter('/repo', run);
    await adapter.scan();
    await adapter.readTicket({ ref: trackerRef(29), title: '', state: 'open' });
    for (const c of calls) {
      const i = c.indexOf('--json');
      if (i >= 0) expect(c[i + 1]!.split(',')).not.toContain('comments');
    }
    calls.length = 0;
    expect(await adapter.readState!({ ref: trackerRef(29), title: '', state: 'open' })).toBe('open');
    expect(calls).toEqual([['issue', 'view', '29', '--json', 'number,state']]);
  });

  it('claim assigns the ambient user; close comments then closes', async () => {
    const { run, calls } = fakeGh();
    const gh = githubAdapter('/repo', run);
    const ticket = { ref: 29 } as any;
    await gh.claim(ticket);
    await gh.close(ticket, 'done');
    expect(calls).toContainEqual(['issue', 'edit', '29', '--add-assignee', '@me']);
    expect(calls).toContainEqual(['issue', 'close', '29', '--comment', 'done']);
  });

  it('close without a comment just closes', async () => {
    const { run, calls } = fakeGh();
    await githubAdapter('/repo', run).close({ ref: 29 } as any, '');
    expect(calls).toContainEqual(['issue', 'close', '29']);
  });

  it('scan asks gh for well past the old 1000-issue cap', async () => {
    const { run, calls } = fakeGh();
    await githubAdapter('/repo', run).scan();
    const call = calls.find((c) => c[0] === 'issue' && c[1] === 'list')!;
    const limit = Number(call[call.indexOf('--limit') + 1]);
    expect(limit).toBeGreaterThan(1000);
  });

  it('warns loudly (never truncates silently) when the safety valve is hit', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    let limitUsed = 0;
    const run: GhRunner = async (args) => {
      if (args[0] === 'issue' && args[1] === 'list') {
        limitUsed = Number(args[args.indexOf('--limit') + 1]);
        return JSON.stringify(Array.from({ length: limitUsed }, (_, i) => ({ ...issue29, number: i + 1 })));
      }
      return '';
    };
    const tickets = await githubAdapter('/repo', run).scan();
    expect(tickets).toHaveLength(limitUsed);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(String(limitUsed)));
    warnSpy.mockRestore();
  });
});

describe('resolveTrackerAdapter', () => {
  const mkRepo = (declaration: string) => {
    const root = mkdtempSync(join(tmpdir(), 'harmonic-tracker-'));
    mkdirSync(join(root, 'docs/agents'), { recursive: true });
    writeFileSync(join(root, 'docs/agents/issue-tracker.md'), declaration);
    return root;
  };

  it('resolves GitHub from the repo declaration', async () => {
    const root = mkRepo('# Issue tracker: GitHub\n\nblah');
    try {
      expect((await resolveTrackerAdapter(root)).name).toBe('github');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves local-markdown from the repo declaration', async () => {
    const root = mkRepo('# Issue tracker: local-markdown\n\nPath: tickets\n');
    try {
      expect((await resolveTrackerAdapter(root)).name).toBe('local-markdown');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves local-markdown case- and separator-insensitively ("Local Markdown")', async () => {
    const root = mkRepo('# Issue tracker: Local Markdown\n\nblah\n');
    try {
      expect((await resolveTrackerAdapter(root)).name).toBe('local-markdown');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves GitLab from the repo declaration (auth via glab, no token)', async () => {
    const root = mkRepo('# Issue tracker: GitLab\n\nProject: mintopia/harmonic\n');
    try {
      expect((await resolveTrackerAdapter(root)).name).toBe('gitlab');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('infers the GitLab project from the git remote when the doc omits it', async () => {
    const root = mkRepo('# Issue tracker: GitLab\n\nIssues live in cloud-agent/base.\n');
    execFileSync('git', ['-C', root, 'init', '-q']);
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'git@gitlab.com:cloud-agent/base.git']);
    try {
      expect((await resolveTrackerAdapter(root)).name).toBe('gitlab');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects an unknown tracker and a missing declaration', async () => {
    const root = mkRepo('# Issue tracker: Linear\n');
    try {
      await expect(resolveTrackerAdapter(root)).rejects.toThrow(/Linear/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    await expect(resolveTrackerAdapter('/no/such/repo')).rejects.toThrow(/No tracker declaration/);
  });
});

describe('resolveTracker (Resolved Tracker surface, issue #83)', () => {
  const mkRepo = (declaration: string) => {
    const root = mkdtempSync(join(tmpdir(), 'harmonic-resolved-'));
    mkdirSync(join(root, 'docs/agents'), { recursive: true });
    writeFileSync(join(root, 'docs/agents/issue-tracker.md'), declaration);
    return root;
  };

  it('resolves to the adapter display label on success', async () => {
    const root = mkRepo('# Issue tracker: GitHub\n');
    try {
      expect(await resolveTracker(root)).toEqual({ ok: true, name: 'github', label: 'GitHub', source: 'detected' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('labels local-markdown as "Local Markdown"', async () => {
    const root = mkRepo('# Issue tracker: Local Markdown\n');
    try {
      expect(await resolveTracker(root)).toMatchObject({ ok: true, name: 'local-markdown', label: 'Local Markdown' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports "no-declaration" when the repo has no issue-tracker.md', async () => {
    expect(await resolveTracker('/no/such/repo')).toMatchObject({ ok: false, code: 'no-declaration' });
  });

  it('reports "unsupported" for a declared name no adapter serves', async () => {
    const root = mkRepo('# Issue tracker: Linear\n');
    try {
      const res = await resolveTracker(root);
      expect(res).toMatchObject({ ok: false, code: 'unsupported' });
      if (!res.ok) expect(res.reason).toMatch(/Linear/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports "misconfigured" for a GitLab declaration with no project and no remote', async () => {
    const root = mkRepo('# Issue tracker: GitLab\n\nIssues live somewhere.\n');
    try {
      expect(await resolveTracker(root)).toMatchObject({ ok: false, code: 'misconfigured' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('local-markdown tracker adapter (mattpocock format)', () => {
  const fixture: Record<string, string> = {
    '01-adapter-interface.md': [
      '# 01 — Tracker Adapter interface',
      '',
      '**What to build:** the normalised Ticket shape and the read path.',
      '',
      '**Blocked by:** None — can start immediately.',
      '',
      '**Status:** ready-for-agent',
      '',
      '- [ ] scan returns tickets',
      '- [ ] readTicket by number',
    ].join('\n'),
    '02-local-markdown.md': [
      '# 02 — local-markdown tracker adapter',
      '',
      '**What to build:** read mattpocock tickets from disk.',
      '',
      '**Blocked by:** 01',
      '',
      '**Status:** ready-for-agent',
      '',
      '- [x] parse heading',
      '- [X] parse status',
    ].join('\n'),
    'notes.md': 'not a ticket (no numeric prefix)',
  };

  const specBody = ['# Spec: local-markdown tracker', '', 'The problem and the solution.'].join('\n');

  const mkTree = (feature = 'harmonic-v1', withSpec = true) => {
    const root = mkdtempSync(join(tmpdir(), 'harmonic-local-md-'));
    const issues = join(root, feature, 'issues');
    mkdirSync(issues, { recursive: true });
    for (const [name, body] of Object.entries(fixture)) writeFileSync(join(issues, name), body);
    if (withSpec) writeFileSync(join(root, feature, 'spec.md'), specBody);
    return root;
  };

  it('scan mints ids from the filename, parses the prose fields, skips non-tickets', async () => {
    const root = mkTree();
    try {
      const tickets = (await localMarkdownAdapter(root).scan()).sort((a, b) => Number(a.ref) - Number(b.ref));
      expect(tickets.map((t) => t.ref)).toEqual(['0', '1', '2']);
      const t1 = tickets.find((t) => t.ref === '1')!;
      expect(t1).toMatchObject({
        title: 'Tracker Adapter interface',
        state: 'open',
        labels: ['ready-for-agent'],
        assignees: [],
        parent: '0',
        isMap: false,
      });
      expect(t1.body).toContain('**What to build:**');
      expect(t1.body).not.toMatch(/^# 01/);
      expect(t1.url).toMatch(/^file:.*01-adapter-interface\.md$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('surfaces spec.md as the wayfinder Map (id 0) that every issue parents to', async () => {
    const root = mkTree();
    try {
      const tickets = await localMarkdownAdapter(root).scan();
      const map = tickets.find((t) => t.ref === '0')!;
      expect(map).toMatchObject({ isMap: true, title: 'local-markdown tracker', parent: null });
      expect(map.body).toBe('The problem and the solution.');
      expect(map.url).toMatch(/spec\.md$/);
      expect(tickets.filter((t) => !t.isMap).every((t) => t.parent === '0')).toBe(true);
      expect(map.blockedBy).toEqual([]);
      expect(map.blocking).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('no spec.md → no Map, and issues have a null parent', async () => {
    const root = mkTree('harmonic-v1', false);
    try {
      const tickets = await localMarkdownAdapter(root).scan();
      expect(tickets.some((t) => t.isMap)).toBe(false);
      expect(tickets.map((t) => t.ref).sort((a, b) => Number(a) - Number(b))).toEqual(['1', '2']);
      expect(tickets.every((t) => t.parent === null)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('synthesises directional edges; a ticket closes when all its checkboxes are ticked', async () => {
    const root = mkTree();
    try {
      const tickets = await localMarkdownAdapter(root).scan();
      const t1 = tickets.find((t) => t.ref === '1')!;
      const t2 = tickets.find((t) => t.ref === '2')!;
      expect(t2.blockedBy).toEqual([{ ref: '1', title: 'Tracker Adapter interface', state: 'open' }]);
      expect(t1.blocking).toEqual([{ ref: '2', title: 'local-markdown tracker adapter', state: 'closed' }]);
      expect(t1.blockedBy).toEqual([]);
      expect(t2.state).toBe('closed');
      expect(t2.closedAt).not.toBeNull();
      expect(t2.labels).toEqual(['ready-for-agent']);
      expect(t1.state).toBe('open');
      expect(t1.closedAt).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('completeness comes from the checkboxes; Status is the fallback when there are none', async () => {
    const root = mkdtempSync(join(tmpdir(), 'harmonic-local-md-'));
    const issues = join(root, 'f', 'issues');
    mkdirSync(issues, { recursive: true });
    const t = (n: number, status: string, ...lines: string[]) =>
      writeFileSync(join(issues, `0${n}-t.md`), [`# 0${n} — T${n}`, '', `**Status:** ${status}`, '', ...lines].join('\n'));
    t(1, 'ready-for-agent', '- [x] a', '- [ ] b');
    t(2, 'ready-for-agent', '- [x] a', '- [X] b');
    t(3, 'done');
    t(4, 'ready-for-agent');
    t(5, 'done', '- [ ] a');
    try {
      const byNum = new Map((await localMarkdownAdapter(root).scan()).map((x) => [x.ref, x.state]));
      expect([byNum.get(trackerRef(1)), byNum.get(trackerRef(2)), byNum.get(trackerRef(3)), byNum.get(trackerRef(4)), byNum.get(trackerRef(5))]).toEqual([
        'open',
        'closed',
        'closed',
        'open',
        'closed',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes close and reopen lifecycle transitions to Status while claim/release remain local-only', async () => {
    const root = mkTree();
    try {
      const md = localMarkdownAdapter(root);
      const file = join(root, 'harmonic-v1', 'issues', '01-adapter-interface.md');
      const before = readFileSync(file, 'utf8');
      const ticket = await md.readTicket({ ref: trackerRef(1), title: '', state: 'open' });
      await md.claim(ticket);
      await md.release(ticket);
      await md.close(ticket, 'accepted');
      expect(readFileSync(file, 'utf8')).not.toBe(before);
      expect(readFileSync(file, 'utf8')).toContain('**Status:** closed');
      expect((await md.readTicket({ ref: trackerRef(1), title: '', state: 'open' })).state).toBe('closed');

      await md.reopen(ticket, 'premature');
      expect(readFileSync(file, 'utf8')).toContain('**Status:** open');
      const after = await md.readTicket({ ref: trackerRef(1), title: '', state: 'closed' });
      expect(after.assignees).toEqual([]);
      expect(after.state).toBe('open');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('closes and reopens a spec.md Map through its own Status, never through ticked boxes (#1071)', async () => {
    const root = mkTree();
    try {
      const md = localMarkdownAdapter(root);
      const file = join(root, 'harmonic-v1', 'spec.md');
      const map = { ref: trackerRef(0), title: '', state: 'open' as const };
      writeFileSync(file, `${specBody}\n\n- [x] a\n`);
      expect(await md.readTicket(map)).toMatchObject({ state: 'open', closedAt: null });

      expect(await md.close(map, 'integrated')).toEqual({ changedPaths: [file] });
      expect(readFileSync(file, 'utf8')).toBe(`${specBody}\n\n- [x] a\n\n**Status:** closed\n`);
      expect(await md.readTicket(map)).toMatchObject({ state: 'closed', isMap: true, closedAt: expect.any(String) });

      await md.reopen(map, 'premature');
      expect((await md.readTicket(map)).state).toBe('open');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('explicit Status is authoritative over ticked boxes; reopen round-trips to open (#237)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'harmonic-local-md-'));
    const issues = join(root, 'f', 'issues');
    mkdirSync(issues, { recursive: true });
    const t = (n: number, status: string, ...lines: string[]) =>
      writeFileSync(join(issues, `0${n}-t.md`), [`# 0${n} — T${n}`, '', `**Status:** ${status}`, '', ...lines].join('\n'));
    t(1, 'open', '- [x] a', '- [X] b');
    t(2, 'closed', '- [x] a', '- [X] b');
    writeFileSync(join(issues, '03-t.md'), ['# 03 — T3', '', '- [x] a', '- [X] b'].join('\n'));
    try {
      const byNum = new Map((await localMarkdownAdapter(root).scan()).map((x) => [x.ref, x.state]));
      expect([byNum.get(trackerRef(1)), byNum.get(trackerRef(2)), byNum.get(trackerRef(3))]).toEqual(['open', 'closed', 'closed']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reopen makes an all-ticked ticket parse open again — no churn (#237)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'harmonic-local-md-'));
    const issues = join(root, 'f', 'issues');
    mkdirSync(issues, { recursive: true });
    const file = join(issues, '01-t.md');
    writeFileSync(file, ['# 01 — T1', '', '**Status:** closed', '', '- [x] a', '- [X] b'].join('\n'));
    try {
      const md = localMarkdownAdapter(root);
      expect((await md.readTicket({ ref: trackerRef(1), title: '', state: 'open' })).state).toBe('closed');
      await md.reopen({ ref: trackerRef(1), title: '', state: 'closed' }, 'premature');
      expect(readFileSync(file, 'utf8')).toContain('- [x] a');
      expect(readFileSync(file, 'utf8')).toContain('**Status:** open');
      expect((await md.readTicket({ ref: trackerRef(1), title: '', state: 'closed' })).state).toBe('open');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const addFeatureB = (root: string) => {
    const issuesB = join(root, 'feature-b', 'issues');
    mkdirSync(issuesB, { recursive: true });
    writeFileSync(join(issuesB, '01-foo.md'), '# 01 — Foo\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n');
    writeFileSync(join(issuesB, '02-bar.md'), '# 02 — Bar\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n');
    writeFileSync(join(root, 'feature-b', 'spec.md'), '# Spec: feature B\n\nBody.');
  };

  it('aggregates coexisting feature specs, namespacing ids per feature', async () => {
    const root = mkTree('feature-a');
    try {
      addFeatureB(root);

      const tickets = (await localMarkdownAdapter(root).scan()).sort((a, b) => Number(a.ref) - Number(b.ref));
      expect(tickets.map((t) => t.ref)).toEqual(['0', '1', '2', '10000', '10001', '10002']);
      expect(tickets.filter((t) => t.isMap).map((t) => t.ref)).toEqual(['0', '10000']);
      expect(tickets.find((t) => t.ref === '1')!.parent).toBe('0');
      expect(tickets.find((t) => t.ref === '10001')!.parent).toBe('10000');
      expect(tickets.find((t) => t.ref === '10002')!.blockedBy).toEqual([
        { ref: '10001', title: 'Foo', state: 'open' },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a feature\'s ids stable across an earlier-sorting insertion via featureIndex', async () => {
    const root = mkTree('m-feature');
    const store = new Map<string, number>();
    const featureIndex = async (slug: string) => store.get(slug) ?? (store.set(slug, store.size), store.size - 1);
    try {
      const before = new Map(
        (await localMarkdownAdapter(root, { featureIndex }).scan()).map((t) => [t.url, t.ref]),
      );

      const issuesA = join(root, 'a-feature', 'issues');
      mkdirSync(issuesA, { recursive: true });
      writeFileSync(join(issuesA, '01-new.md'), '# 01 — New\n\n**Status:** ready-for-agent\n');

      const after = await localMarkdownAdapter(root, { featureIndex }).scan();
      for (const t of after) if (before.has(t.url)) expect(t.ref).toBe(before.get(t.url));
      const priorRefs = new Set(before.values());
      const aIds = after.filter((t) => t.url.includes('/a-feature/')).map((t) => t.ref);
      expect(aIds.length).toBe(1);
      for (const id of aIds) expect(priorRefs.has(id)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('gitlab tracker adapter', () => {
  const issues: Record<number, any> = {
    36: {
      iid: 36,
      title: 'GitLab tracker adapter',
      state: 'opened',
      description: 'Part of #19\n\nBlocked by: #22',
      created_at: '2026-08-08T10:00:00Z',
      closed_at: null,
      labels: ['ready-for-agent'],
      assignees: [],
      web_url: 'https://gitlab.com/mintopia/harmonic/-/issues/36',
    },
    22: {
      iid: 22,
      title: 'The Tracker Adapter interface',
      state: 'closed',
      description: 'The spine.',
      created_at: '2026-08-06T10:00:00Z',
      closed_at: '2026-08-07T09:00:00Z',
      labels: ['wayfinder:map'],
      assignees: [{ id: 5, username: 'mintopia' }],
      web_url: 'https://gitlab.com/mintopia/harmonic/-/issues/22',
    },
  };

  function fakeGlab() {
    const writes: { method: string; path: string }[] = [];
    const reads: string[] = [];
    const run: GlabRunner = async (args) => {
      const xi = args.indexOf('-X');
      const method = xi === -1 ? 'GET' : args[xi + 1]!;
      const path = '/' + args[args.length - 1]!.replace(/^projects\/[^/]+\//, '');
      if (method !== 'GET') writes.push({ method, path });
      else reads.push(path);
      if (args[args.length - 1] === 'user') return JSON.stringify({ id: 7, username: 'harmonic-bot' });
      if (/^\/issues\?.*per_page/.test(path)) {
        const page = Number(new URLSearchParams(path.split('?')[1]).get('page') ?? '1');
        const wantedState = new URLSearchParams(path.split('?')[1]).get('state');
        const matching = Object.values(issues).filter((i) => wantedState === null || wantedState === 'all' || (wantedState === 'opened' ? i.state !== 'closed' : i.state === wantedState));
        return JSON.stringify(page === 1 ? matching : []);
      }
      const notes = path.match(/\/issues\/(\d+)\/notes/);
      if (notes) {
        if (method === 'POST') return JSON.stringify({});
        return JSON.stringify([
          { body: 'first', system: false, author: { username: 'mintopia' }, created_at: '2026-08-08T12:00:00Z' },
          { body: 'assigned', system: true, author: { username: 'mintopia' }, created_at: '2026-08-08T12:01:00Z' },
        ]);
      }
      const single = path.match(/\/issues\/(\d+)(\?|$)/);
      if (single) return JSON.stringify(issues[Number(single[1])]);
      return JSON.stringify({});
    };
    return { run, writes, reads };
  }

  const cfg = { project: 'mintopia/harmonic', repoRoot: '/repo' };

  it('scan asks only for open issues and synthesises directional edges', async () => {
    const { run, reads } = fakeGlab();
    const gl = gitlabAdapter(cfg, run);
    expect(gl.scansOpenOnly).toBe(true);
    const tickets = await gl.scan();
    expect(reads.filter((r) => r.startsWith('/issues?'))).toEqual([expect.stringContaining('state=opened')]);
    const t36 = tickets.find((t) => t.ref === '36')!;
    expect(tickets.find((t) => t.ref === '22')).toBeUndefined();
    expect(t36).toMatchObject({
      ref: '36',
      state: 'open',
      parent: '19',
      isMap: false,
      labels: ['ready-for-agent'],
      url: 'https://gitlab.com/mintopia/harmonic/-/issues/36',
    });
    expect(t36.blockedBy).toEqual([{ ref: '22', title: 'The Tracker Adapter interface', state: 'closed' }]);
    expect(reads).toContain('/issues/22');
  });

  it('readTicket reads a closed ticket with single-issue requests, never a scan', async () => {
    const { run, reads } = fakeGlab();
    const gl = gitlabAdapter(cfg, run);
    const closed = await gl.readTicket({ ref: trackerRef(22), title: '', state: 'closed' });
    expect(closed).toMatchObject({ ref: '22', state: 'closed', isMap: true, assignees: ['mintopia'] });
    const open = await gl.readTicket({ ref: trackerRef(36), title: '', state: 'open' });
    expect(open).toMatchObject({ ref: '36', parent: '19' });
    expect(open.blockedBy).toEqual([{ ref: '22', title: 'The Tracker Adapter interface', state: 'closed' }]);
    expect(reads.some((r) => r.startsWith('/issues?'))).toBe(false);
  });

  it('readTicket surfaces a non-404 blocker lookup failure instead of dropping the blocker', async () => {
    const { run } = fakeGlab();
    const failing: GlabRunner = async (args, cwd) => {
      if (/\/issues\/22$/.test(args[args.length - 1]!)) throw new GlabError('glab api failed: 500', '500 Server Error');
      return run(args, cwd);
    };
    await expect(gitlabAdapter(cfg, failing).readTicket({ ref: trackerRef(36), title: '', state: 'open' })).rejects.toThrow('500');
  });

  it('a 500 on an iid containing "404" propagates; a real glab 404 reads as not found', async () => {
    const { run } = fakeGlab();
    const blocked = { ...issues[36], iid: 36, description: '## Blocked by\n- #1404\n' };
    const withBlocker = (failure: GlabError): GlabRunner => async (args, cwd) => {
      const last = args[args.length - 1]!;
      if (/\/issues\/1404$/.test(last)) throw failure;
      if (/\/issues\/36$/.test(last)) return JSON.stringify(blocked);
      return run(args, cwd);
    };
    const ref = { ref: trackerRef(36), title: '', state: 'open' } as const;
    await expect(gitlabAdapter(cfg, withBlocker(new GlabError('glab api projects/p/issues/1404 failed: 500 Server Error', '500 Server Error'))).readTicket(ref)).rejects.toThrow('500');
    const gone = await gitlabAdapter(cfg, withBlocker(new GlabError('glab api projects/p/issues/1404 failed: 404 Not Found', 'glab: 404 Not Found (HTTP 404)'))).readTicket(ref);
    expect(gone.blockedBy).toEqual([]);
  });

  it('readState issues one single-issue request', async () => {
    const { run, reads } = fakeGlab();
    expect(await gitlabAdapter(cfg, run).readState!({ ref: trackerRef(22), title: '', state: 'open' })).toBe('closed');
    expect(reads).toEqual(['/issues/22']);
  });

  it('claim unions our id onto the current assignees; close comments then closes', async () => {
    const { run, writes } = fakeGlab();
    const gl = gitlabAdapter(cfg, run);
    await gl.claim({ ref: 36 } as any);
    await gl.close({ ref: 36 } as any, 'done');
    const put = writes.find((w) => w.method === 'PUT' && w.path.includes('assignee_ids'))!;
    expect(put.path).toContain('7');
    expect(writes.some((w) => w.method === 'POST' && /\/issues\/36\/notes\?body=done/.test(w.path))).toBe(true);
    expect(writes.some((w) => w.method === 'PUT' && /\/issues\/36\?state_event=close/.test(w.path))).toBe(true);
  });

  it('scan follows pages past the old 1000-issue (10-page) cap', async () => {
    const totalIssues = 1250;
    const run: GlabRunner = async (args) => {
      const path = args[args.length - 1]!;
      const page = Number(new URLSearchParams(path.split('?')[1]).get('page') ?? '1');
      const start = (page - 1) * 100;
      const batch = Array.from({ length: Math.max(0, Math.min(100, totalIssues - start)) }, (_, i) => ({
        ...issues[36],
        iid: start + i + 1,
      }));
      return JSON.stringify(batch);
    };
    const tickets = await gitlabAdapter(cfg, run).scan();
    expect(tickets).toHaveLength(totalIssues);
  });

  it('detects the free-tier epic conventions: Epic-titled container, "Part of epic #n", and the "## Blocked by" section', async () => {
    const epicFixtures: Record<number, any> = {
      33: {
        iid: 33,
        title: 'Epic: binary fleet version parity',
        state: 'opened',
        description:
          'Epic: bring the fleet to one bar.\n\n## Children\n- [ ] #34 — proxy stamp\n- [ ] #40 — proxy self-update *(blocked by #34)*\n\nThe two real edges are #40←#34.',
        created_at: '2026-09-08T10:00:00Z',
        closed_at: null,
        labels: [],
        assignees: [],
        web_url: 'https://gitlab.com/cloud-agent/base/-/issues/33',
      },
      34: {
        iid: 34,
        title: 'Fix proxy version stamp',
        state: 'opened',
        description: '## Acceptance criteria\n- [ ] stamp\n\n## Blocked by\nNone (can start immediately).\n\nPart of epic #33.',
        created_at: '2026-09-08T10:00:00Z',
        closed_at: null,
        labels: ['ready-for-agent'],
        assignees: [],
        web_url: 'https://gitlab.com/cloud-agent/base/-/issues/34',
      },
      40: {
        iid: 40,
        title: 'Proxy self-update',
        state: 'opened',
        description:
          '## Acceptance criteria\n- [ ] self-update\n\n## Blocked by\n- #34 — proxy must report a real semver first.\n\nPart of epic #33.',
        created_at: '2026-09-08T10:00:00Z',
        closed_at: null,
        labels: ['ready-for-agent'],
        assignees: [],
        web_url: 'https://gitlab.com/cloud-agent/base/-/issues/40',
      },
    };
    const run: GlabRunner = async (args) => {
      const path = args[args.length - 1]!;
      if (/^\/?projects\/.*\/issues\?.*per_page/.test(path)) {
        const page = Number(new URLSearchParams(path.split('?')[1]).get('page') ?? '1');
        return JSON.stringify(page === 1 ? Object.values(epicFixtures) : []);
      }
      return JSON.stringify({});
    };
    const tickets = await gitlabAdapter(cfg, run).scan();
    const t = (n: number) => tickets.find((x) => x.ref === trackerRef(n))!;

    expect(t(33).labels).toContain('epic');
    expect(t(33).isMap).toBe(false);
    expect(t(33).blockedBy).toEqual([]);
    expect(t(33).parent).toBeNull();

    expect(t(34).parent).toBe('33');
    expect(t(40).parent).toBe('33');
    expect(t(34).blockedBy).toEqual([]);
    expect(t(40).blockedBy).toEqual([{ ref: '34', title: 'Fix proxy version stamp', state: 'open' }]);
    expect(t(34).blocking).toEqual([{ ref: '40', title: 'Proxy self-update', state: 'open' }]);
  });

  it('warns loudly (never truncates silently) when the page safety valve is hit', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const run: GlabRunner = async (args) => {
      const path = args[args.length - 1]!;
      const page = Number(new URLSearchParams(path.split('?')[1]).get('page') ?? '1');
      const start = (page - 1) * 100;
      return JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ ...issues[36], iid: start + i + 1 })));
    };
    const tickets = await gitlabAdapter(cfg, run).scan();
    expect(tickets.length).toBeGreaterThan(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('safety valve'));
    warnSpy.mockRestore();
  });
});
