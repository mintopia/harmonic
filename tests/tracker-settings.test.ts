// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../web/src/api.js';
import { CodeRepositorySection, IssueTrackerSection, TriageLabelsSection } from '../web/src/components/TrackerSettings.js';
import { type WorkspaceRenderCtx } from '../web/src/components/settings-schema.js';
import { type ChildRepo, type TrackerKindInfo, type VerifyResult, type Workspace } from '../web/src/types.js';
import { cleanup, flush, makeConfig, makeWorkspace, mountComponent } from './component-smoke-harness.js';
import { REPOSITORY_KINDS, REPOSITORY_LABEL, RESOLVE_FAILURE_LABEL, applyTrackerSetting, applyTriageLabel, parseCodeRepositoryOverride, setChildCodeRepository, toggleChildRepo, triageLabelSource, trackerStripRules } from '../web/src/tracker-settings-model.js';


afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

const kinds: TrackerKindInfo[] = [
  { id: 'github', label: 'GitHub', secretNames: [], settingsSchema: { type: 'object', properties: {} }, capabilities: {} },
  {
    id: 'forgejo',
    label: 'Forgejo',
    secretNames: ['forgejoToken'],
    settingsSchema: {
      type: 'object',
      properties: { host: { type: 'string', title: 'Host' }, authMode: { type: 'string', enum: ['token', 'basic'] } },
      required: ['host'],
    },
    capabilities: {},
  },
  {
    id: 'jira',
    label: 'Jira',
    secretNames: ['JIRA_TOKEN'],
    settingsSchema: { type: 'object', properties: { baseUrl: { type: 'string', title: 'Base URL' } }, required: ['baseUrl'] },
    capabilities: {},
  },
];

function stubApi(opts: { secretSet?: boolean; verify?: VerifyResult } = {}) {
  vi.spyOn(api, 'trackerKinds').mockResolvedValue({ kinds });
  vi.spyOn(api, 'trackerDetection').mockResolvedValue({
    detectedTracker: { name: 'GitHub', kind: 'github' },
    detectedCodeRepository: 'github',
    repoDocTriageLabels: {},
  });
  vi.spyOn(api, 'childRepos').mockResolvedValue({ childRepos: [] });
  vi.spyOn(api, 'secretStatus').mockResolvedValue({ name: 'forgejoToken', set: opts.secretSet ?? false });
  vi.spyOn(api, 'verifyTracker').mockResolvedValue(opts.verify ?? { ok: true, identity: 'octocat' });
  vi.spyOn(api, 'verifyRepository').mockResolvedValue(opts.verify ?? { ok: true, identity: 'octocat' });
  return {
    setSecret: vi.spyOn(api, 'setSecret').mockResolvedValue(null),
    clearSecret: vi.spyOn(api, 'clearSecret').mockResolvedValue(null),
  };
}

const seen: { latest: Workspace | null } = { latest: null };

function Harness({ initial, Section, onChange = (w) => { seen.latest = w; } }: { initial: Workspace; Section: typeof IssueTrackerSection; onChange?: (w: Workspace) => void }) {
  const [workspace, setWorkspaceState] = useState(initial);
  const setWorkspace = (next: Workspace) => {
    onChange(next);
    setWorkspaceState(next);
  };
  const ctx: WorkspaceRenderCtx = {
    surface: 'workspace',
    config: makeConfig(),
    workspace,
    pristineWorkspace: initial,
    setWorkspace,
    errors: {},
    blockedByRunningTask: false,
    onRequestDelete: () => {},
  };
  return createElement(Section, { ctx });
}

const forgejo = () =>
  makeWorkspace({
    id: 3,
    trackerEnabled: true,
    configuredTracker: { kind: 'forgejo', settings: { host: 'https://git.example.com' } },
    resolvedTracker: { ok: true, label: 'Forgejo', kind: 'forgejo', source: 'configured', code: null, reason: null },
  });

function button(host: HTMLElement, text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === text || b.getAttribute('aria-label') === text);
  if (!found) throw new Error(`no button "${text}"`);
  return found as HTMLButtonElement;
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
    await flush();
  });
}

describe('Issue tracker section', () => {
  it('inherit: no kind settings, shows the detected declaration', async () => {
    stubApi();
    const host = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 3 }), Section: IssueTrackerSection }));
    expect(host.querySelector<HTMLInputElement>('#workspace-tracker-kind-inherit')!.checked).toBe(true);
    expect(host.textContent).toContain('Inherit (automatic)');
    expect(host.textContent).toContain('Inherited: the repo declares GitHub');
    expect(host.querySelector('#workspace-tracker-setting-host')).toBeNull();
  });

  it('a kind selected renders its schema fields and resolved source', async () => {
    stubApi();
    const host = await mountComponent(createElement(Harness, { initial: forgejo(), Section: IssueTrackerSection }));
    expect(host.querySelector<HTMLInputElement>('#workspace-tracker-setting-host')!.value).toBe('https://git.example.com');
    expect(host.querySelector('#workspace-tracker-setting-authMode')).not.toBeNull();
    expect(host.textContent).toContain('Resolved: Forgejo via Configured');
  });

  it('warns, without blocking, when a tracker base URL is not HTTPS', async () => {
    stubApi();
    const jira = (baseUrl: string) =>
      makeWorkspace({ id: 3, trackerEnabled: true, configuredTracker: { kind: 'jira', settings: { baseUrl } } });
    const insecure = await mountComponent(createElement(Harness, { initial: jira('http://jira.internal'), Section: IssueTrackerSection }));
    expect(insecure.querySelector('[role=alert]')?.textContent).toContain('not HTTPS');
    await cleanup();
    const secure = await mountComponent(createElement(Harness, { initial: jira('https://jira.example.com'), Section: IssueTrackerSection }));
    expect(secure.querySelector('[role=alert]')).toBeNull();
  });

  it('selecting Inherit clears the Configured Tracker', async () => {
    stubApi();
    const host = await mountComponent(createElement(Harness, { initial: forgejo(), Section: IssueTrackerSection }));
    expect(host.querySelector<HTMLInputElement>('#workspace-tracker-kind-forgejo')!.checked).toBe(true);
    await click(host.querySelector<HTMLInputElement>('#workspace-tracker-kind-inherit')!);
    expect(seen.latest?.configuredTracker).toBeNull();
  });

  it('secret not set offers Set only; the value is never shown', async () => {
    const spies = stubApi({ secretSet: false });
    const host = await mountComponent(createElement(Harness, { initial: forgejo(), Section: IssueTrackerSection }));
    expect(host.textContent).toContain('Not set');
    expect(() => button(host, 'Clear forgejoToken')).toThrow();
    await click(button(host, 'Set'));
    const input = host.querySelector<HTMLInputElement>('input[type=password]')!;
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 's3cret');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(button(host, 'Save'));
    expect(spies.setSecret).toHaveBeenCalledWith(3, 'forgejoToken', 's3cret');
  });

  it('secret set offers Replace and Clear', async () => {
    const spies = stubApi({ secretSet: true });
    const host = await mountComponent(createElement(Harness, { initial: forgejo(), Section: IssueTrackerSection }));
    expect(host.textContent).toContain('Set');
    expect(() => button(host, 'Replace')).not.toThrow();
    await click(button(host, 'Clear forgejoToken'));
    expect(spies.clearSecret).toHaveBeenCalledWith(3, 'forgejoToken');
  });

  it('verify success shows the identity', async () => {
    stubApi({ verify: { ok: true, identity: 'octocat' } });
    const host = await mountComponent(createElement(Harness, { initial: forgejo(), Section: IssueTrackerSection }));
    await click(button(host, 'Verify tracker'));
    expect(host.textContent).toContain('Verified as octocat');
  });

  it('verify failure shows the error', async () => {
    stubApi({ verify: { ok: false, reason: '401 bad credentials' } });
    const host = await mountComponent(createElement(Harness, { initial: forgejo(), Section: IssueTrackerSection }));
    await click(button(host, 'Verify tracker'));
    expect(host.textContent).toContain('401 bad credentials');
  });
});

describe('Code repository section', () => {
  it('shows the detected forge and verifies', async () => {
    stubApi();
    const host = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 3 }), Section: CodeRepositorySection }));
    expect(host.textContent).toContain('GitHub');
    expect(host.querySelector<HTMLSelectElement>('#workspace-code-repository')!.value).toBe('');
    await click(button(host, 'Verify repository'));
    expect(host.textContent).toContain('Reachable on octocat');
    expect(host.textContent).toContain('Detected');
    expect(host.querySelector('#workspace-code-token')!.textContent).toBe('Ambient · gh credentials');
    expect(host.textContent).not.toContain('FORGEJO_TOKEN');
  });

  it('offers the FORGEJO_TOKEN Secret when the Code Repository is Forgejo and no Forgejo tracker supplies one', async () => {
    stubApi();
    const host = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 3, codeRepository: 'forgejo' }), Section: CodeRepositorySection }));
    expect(host.textContent).toContain('The Forgejo API token');
    const withTracker = await mountComponent(
      createElement(Harness, { initial: makeWorkspace({ id: 4, codeRepository: 'forgejo', configuredTracker: { kind: 'forgejo' } }), Section: CodeRepositorySection }),
    );
    expect(withTracker.textContent).toContain('Secret · FORGEJO_TOKEN');
    expect(withTracker.textContent).not.toContain('The Forgejo API token');
  });
});

describe('tracker detection sharing', () => {
  it('fetches detection once when both sections mount together', async () => {
    stubApi();
    const host = await mountComponent(
      createElement(
        'div',
        null,
        createElement(Harness, { initial: makeWorkspace({ id: 3 }), Section: IssueTrackerSection }),
        createElement(Harness, { initial: makeWorkspace({ id: 3 }), Section: CodeRepositorySection }),
      ),
    );
    expect(host.textContent).toContain('GitHub');
    expect(vi.mocked(api.trackerDetection)).toHaveBeenCalledTimes(1);
  });
});

describe('Triage labels section', () => {
  it('uses the defaults as placeholders and inherits when empty', async () => {
    stubApi();
    const host = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 3 }), Section: TriageLabelsSection }));
    const input = host.querySelector<HTMLInputElement>('#workspace-triage-wayfinderMap')!;
    expect(input.placeholder).toBe('wayfinder:map');
    expect(input.value).toBe('');
    expect(seen.latest?.triageLabels).toBeNull();
  });

  it('shows only Configured chips and a retry when detection fails', async () => {
    stubApi();
    vi.mocked(api.trackerDetection).mockRejectedValue(new Error('detection down'));
    const initial = makeWorkspace({ id: 3, triageLabels: { readyForAgent: 'mine' } });
    const host = await mountComponent(createElement(Harness, { initial, Section: TriageLabelsSection }));
    const sources = [...host.querySelectorAll('tbody tr')].map((r) => r.querySelectorAll('td')[2]!.textContent);
    expect(sources).toEqual(['Configured', '', '', '']);
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('Retry');
  });

  it('shows each role with the Source that supplies its label', async () => {
    stubApi();
    vi.mocked(api.trackerDetection).mockResolvedValue({
      detectedTracker: null,
      detectedCodeRepository: null,
      repoDocTriageLabels: { epic: 'big', readyForAgent: 'go' },
    });
    const initial = makeWorkspace({ id: 3, triageLabels: { readyForAgent: 'mine' } });
    const host = await mountComponent(createElement(Harness, { initial, Section: TriageLabelsSection }));
    const rows = [...host.querySelectorAll('tbody tr')].map((r) => [...r.querySelectorAll('td')].map((c) => c.querySelector('input')?.placeholder ?? c.textContent));
    expect(rows).toEqual([
      ['Pick up for an agent', 'go', 'Configured'],
      ['Needs a human', 'ready-for-human', 'Default'],
      ['Epic', 'big', 'Repo doc'],
      ['Wayfinder map', 'wayfinder:map', 'Default'],
    ]);
    expect([...host.querySelectorAll('th')].map((h) => h.textContent)).toEqual(['Role', 'Label', 'Source']);
  });
});

function stubChildRepos(childRepos: ChildRepo[]) {
  return vi.spyOn(api, 'childRepos').mockResolvedValue({ childRepos });
}

const usable = (path: string, branch: string, detectedCodeRepository: ChildRepo['detectedCodeRepository'] = null): ChildRepo => ({
  path,
  branch,
  problems: [],
  detectedCodeRepository,
});

const childSelect = (host: HTMLElement, path: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="Code Repository for ${path}"]`);

async function choose(el: HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
  });
}

const childSwitch = (host: HTMLElement, path: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('button[role="switch"]')].find((b) => b.getAttribute('aria-label')?.includes(path))!;

describe('Child Repos list', () => {
  it('renders nothing while loading and when no Child Repo is found', async () => {
    stubApi();
    let resolve: (v: { childRepos: ChildRepo[] }) => void = () => {};
    vi.spyOn(api, 'childRepos').mockReturnValue(new Promise((r) => { resolve = r; }));
    const host = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 3 }), Section: CodeRepositorySection }));
    expect(host.textContent).not.toContain('Child Repos');
    expect(host.querySelectorAll('button[role="switch"]')).toHaveLength(0);
    await act(async () => resolve({ childRepos: [] }));
    await flush();
    expect(host.textContent).not.toContain('Child Repos');
  });

  it('lists a row per Child Repo with its path and branch, on by default', async () => {
    stubApi();
    stubChildRepos([usable('packages/api', 'main'), usable('packages/web', 'develop')]);
    const host = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 3 }), Section: CodeRepositorySection }));
    expect(host.textContent).toContain('Child Repos');
    const rows = [...host.querySelectorAll('[data-child-repo]')].map((r) => r.textContent);
    expect(rows.map((r) => r?.startsWith('packages/apimain'))).toEqual([true, false]);
    expect(rows[1]).toMatch(/^packages\/webdevelop/);
    expect(childSwitch(host, 'packages/api').getAttribute('aria-checked')).toBe('true');
  });

  it('draws the switch from the draft and toggling edits it', async () => {
    stubApi();
    stubChildRepos([usable('packages/api', 'main'), usable('packages/web', 'develop')]);
    const host = await mountComponent(
      createElement(Harness, { initial: makeWorkspace({ id: 3, disabledChildRepos: ['packages/web'] }), Section: CodeRepositorySection }),
    );
    expect(childSwitch(host, 'packages/web').getAttribute('aria-checked')).toBe('false');
    await click(childSwitch(host, 'packages/api'));
    expect(seen.latest?.disabledChildRepos).toEqual(['packages/api', 'packages/web']);
    await click(childSwitch(host, 'packages/api'));
    await click(childSwitch(host, 'packages/web'));
    expect(seen.latest?.disabledChildRepos).toBeNull();
  });

  it('shows an unusable Child Repo off and disabled with the exact ignore line', async () => {
    stubApi();
    stubChildRepos([
      { path: 'vendor/scratch', branch: 'main', problems: [{ kind: 'not-ignored', ignoreLine: '/vendor/scratch/' }], detectedCodeRepository: null },
      { path: 'tools/old', branch: null, problems: [{ kind: 'detached-head' }, { kind: 'not-ignored', ignoreLine: '/tools/old/' }], detectedCodeRepository: null },
    ]);
    const host = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 3 }), Section: CodeRepositorySection }));
    const scratch = childSwitch(host, 'vendor/scratch');
    expect(scratch.getAttribute('aria-checked')).toBe('false');
    expect(scratch.disabled).toBe(true);
    const rows = [...host.querySelectorAll('[data-child-repo]')];
    expect(rows[0]!.textContent).toContain('Unusable');
    expect(rows[0]!.textContent).toContain('isn’t gitignored');
    expect(rows[0]!.querySelector('code')!.textContent).toBe('/vendor/scratch/');
    expect(rows[1]!.textContent).toContain('HEAD is detached');
    expect(rows[1]!.textContent).toContain('Check out a branch');
    expect(rows[1]!.querySelector('code')!.textContent).toBe('/tools/old/');
    expect(rows[1]!.textContent).not.toContain('Detached HEAD');
    expect(childSwitch(host, 'tools/old').disabled).toBe(true);
  });

  it('explains a Child Repo whose path contains whitespace', async () => {
    stubApi();
    stubChildRepos([{ path: 'my tools/x', branch: 'main', problems: [{ kind: 'whitespace-in-path' }], detectedCodeRepository: null }]);
    const host = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 3 }), Section: CodeRepositorySection }));
    const row = host.querySelector('[data-child-repo]')!;
    expect(row.textContent).toContain('Unusable');
    expect(row.textContent).toContain('Its path contains whitespace, so workflow commands can’t list it safely. Rename the folder to use it.');
    expect(childSwitch(host, 'my tools/x').disabled).toBe(true);
    expect(childSwitch(host, 'my tools/x').getAttribute('aria-checked')).toBe('false');
  });

  it('shows a retry when the list fails to load', async () => {
    stubApi();
    vi.spyOn(api, 'childRepos').mockRejectedValueOnce(new Error('scan failed')).mockResolvedValue({ childRepos: [usable('a', 'main')] });
    const host = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 3 }), Section: CodeRepositorySection }));
    const alert = [...host.querySelectorAll('[role="alert"]')].find((a) => a.textContent?.includes('scan failed'))!;
    expect(alert.textContent).toContain('Retry');
    await click(alert.querySelector('button')!);
    expect(host.textContent).toContain('Child Repos');
  });

  it('refetches when the saved Working Directory changes', async () => {
    stubApi();
    const spy = stubChildRepos([usable('a', 'main')]);
    const first = makeWorkspace({ id: 3, workingDir: '/one' });
    function Switcher() {
      const [initial, setInitial] = useState(first);
      return createElement('div', null, createElement('button', { id: 'move', onClick: () => setInitial({ ...first, workingDir: '/two' }) }), createElement(Harness, { initial, Section: CodeRepositorySection }));
    }
    const host = await mountComponent(createElement(Switcher));
    expect(spy).toHaveBeenCalledTimes(1);
    await click(host.querySelector<HTMLButtonElement>('#move')!);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('Child Repo Code Repository', () => {
  it('shows the detected forge and edits the draft override, null again on Detected from origin', async () => {
    stubApi();
    stubChildRepos([usable('packages/api', 'main', 'github'), usable('packages/web', 'develop')]);
    const host = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 3 }), Section: CodeRepositorySection }));
    const rows = [...host.querySelectorAll('[data-child-repo]')];
    expect(rows[0]!.textContent).toContain('GitHub');
    expect(rows[0]!.textContent).toContain('Detected');
    expect(rows[1]!.textContent).toContain('None detected from the origin remote');
    const select = childSelect(host, 'packages/api')!;
    expect(select.value).toBe('');
    expect(select.options[0]!.textContent).toBe('Detected from origin');
    await choose(select, 'gitlab');
    expect(seen.latest?.childCodeRepositories).toEqual({ 'packages/api': 'gitlab' });
    await choose(childSelect(host, 'packages/api')!, '');
    expect(seen.latest?.childCodeRepositories).toBeNull();
  });

  it('offers the select on a switched-off usable repo but not on an unusable one', async () => {
    stubApi();
    stubChildRepos([usable('a', 'main', 'github'), { path: 'b', branch: null, problems: [{ kind: 'detached-head' }], detectedCodeRepository: null }]);
    const host = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 3, disabledChildRepos: ['a'] }), Section: CodeRepositorySection }));
    expect(childSelect(host, 'a')).not.toBeNull();
    expect(childSelect(host, 'b')).toBeNull();
  });

  it('offers the FORGEJO_TOKEN Secret for a switched-on Forgejo Child Repo only', async () => {
    stubApi();
    stubChildRepos([usable('a', 'main', 'forgejo')]);
    const on = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 3 }), Section: CodeRepositorySection }));
    expect(on.textContent).toContain('The Forgejo API token');
    stubChildRepos([usable('a', 'main', 'github')]);
    const overridden = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 4, childCodeRepositories: { a: 'forgejo' } }), Section: CodeRepositorySection }));
    expect(overridden.textContent).toContain('The Forgejo API token');
    stubChildRepos([usable('a', 'main', 'forgejo')]);
    const off = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 5, disabledChildRepos: ['a'] }), Section: CodeRepositorySection }));
    expect(off.textContent).not.toContain('The Forgejo API token');
    const tracker = await mountComponent(createElement(Harness, { initial: makeWorkspace({ id: 6, configuredTracker: { kind: 'forgejo' } }), Section: CodeRepositorySection }));
    expect(tracker.textContent).not.toContain('The Forgejo API token');
  });

  it('setChildCodeRepository sets, replaces and clears one path', () => {
    expect(setChildCodeRepository(null, 'a', 'gitlab')).toEqual({ a: 'gitlab' });
    expect(setChildCodeRepository({ a: 'gitlab' }, 'b', 'git')).toEqual({ a: 'gitlab', b: 'git' });
    expect(setChildCodeRepository({ a: 'gitlab', b: 'git' }, 'a', null)).toEqual({ b: 'git' });
    expect(setChildCodeRepository({ a: 'gitlab' }, 'a', null)).toBeNull();
  });
});

describe('toggleChildRepo', () => {
  it('switching off adds the path, sorted', () => {
    expect(toggleChildRepo(null, 'b', false)).toEqual(['b']);
    expect(toggleChildRepo(['b'], 'a', false)).toEqual(['a', 'b']);
  });

  it('switching on removes the path and returns null when nothing is off', () => {
    expect(toggleChildRepo(['a', 'b'], 'a', true)).toEqual(['b']);
    expect(toggleChildRepo(['a'], 'a', true)).toBeNull();
  });

  it('is idempotent and round-trips to the same set', () => {
    expect(toggleChildRepo(['a'], 'a', false)).toEqual(['a']);
    expect(toggleChildRepo(null, 'a', true)).toBeNull();
    expect(toggleChildRepo(toggleChildRepo(['b'], 'a', false), 'a', true)).toEqual(['b']);
  });
});

describe('applyTrackerSetting', () => {
  it('merges a key into existing settings', () => {
    expect(applyTrackerSetting('jira', { site: 'a' }, 'project', 'P')).toEqual({ kind: 'jira', settings: { site: 'a', project: 'P' } });
  });

  it('removes a key set to undefined and keeps the others', () => {
    expect(applyTrackerSetting('jira', { site: 'a', project: 'P' }, 'project', undefined)).toEqual({ kind: 'jira', settings: { site: 'a' } });
  });

  it('omits settings entirely once the last key is removed', () => {
    expect(applyTrackerSetting('jira', { site: 'a' }, 'site', undefined)).toEqual({ kind: 'jira' });
  });

  it('starts from nothing and never mutates its input', () => {
    const current = { site: 'a' };
    expect(applyTrackerSetting('jira', undefined, 'site', 'b')).toEqual({ kind: 'jira', settings: { site: 'b' } });
    applyTrackerSetting('jira', current, 'site', undefined);
    expect(current).toEqual({ site: 'a' });
  });
});

describe('applyTriageLabel', () => {
  it('sets a role', () => {
    expect(applyTriageLabel(null, 'epic', 'big')).toEqual({ epic: 'big' });
  });

  it('drops a role cleared to an empty string', () => {
    expect(applyTriageLabel({ epic: 'big', readyForAgent: 'go' }, 'epic', '')).toEqual({ readyForAgent: 'go' });
  });

  it('collapses to null when no role remains', () => {
    expect(applyTriageLabel({ epic: 'big' }, 'epic', '')).toBeNull();
  });
});

describe('code repository kinds', () => {
  it('derives the kind list from the label table', () => {
    expect([...REPOSITORY_KINDS]).toEqual(Object.keys(REPOSITORY_LABEL));
  });

  it('narrows known kinds and maps anything else to automatic', () => {
    expect(parseCodeRepositoryOverride('gitlab')).toBe('gitlab');
    expect(parseCodeRepositoryOverride('')).toBeNull();
    expect(parseCodeRepositoryOverride('toString')).toBeNull();
  });
});

describe('RESOLVE_FAILURE_LABEL', () => {
  it('covers every failure code with a Tracker-capitalised label', () => {
    expect(Object.keys(RESOLVE_FAILURE_LABEL).sort()).toEqual(['misconfigured', 'no-declaration', 'unsupported']);
  });
});

describe('triageLabelSource', () => {
  it('prefers the Configured label, then the repo doc, then the default', () => {
    expect(triageLabelSource('epic', { epic: 'x' }, { epic: 'y' })).toBe('configured');
    expect(triageLabelSource('epic', null, { epic: 'y' })).toBe('repo-doc');
    expect(triageLabelSource('epic', { readyForAgent: 'x' }, {})).toBe('default');
    expect(triageLabelSource('epic', null, undefined)).toBe('default');
  });
});

describe('trackerStripRules', () => {
  const resolved = (source: 'configured' | 'detected' | 'code-repository') =>
    ({ ok: true, label: 'GitHub Issues', kind: 'github', source, code: null, reason: null }) as const;
  const inUse = (source: 'configured' | 'detected' | 'code-repository') =>
    trackerStripRules(resolved(source)).map((r) => (r.always ? r.caption : null));

  it('marks only the rung that resolved', () => {
    expect(inUse('configured')).toEqual(['1st · in use', null, null]);
    expect(inUse('detected')).toEqual([null, '2nd · in use', null]);
    expect(inUse('code-repository')).toEqual([null, null, '3rd · in use']);
  });

  it('names the resolved tracker on the used rung and marks none when unresolved', () => {
    expect(trackerStripRules(resolved('detected'))[1]?.note).toBe('GitHub Issues');
    expect(trackerStripRules(null).some((r) => r.always)).toBe(false);
    const failed = { ok: false, label: null, kind: null, source: null, code: 'no-declaration', reason: 'x' } as const;
    expect(trackerStripRules(failed).some((r) => r.always)).toBe(false);
  });
});
