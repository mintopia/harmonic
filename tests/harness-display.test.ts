// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { harnessLabel, HARNESS_IDS } from '../src/domain/harness.js';
import { validateModelOption } from '../web/src/components/model-option-model.js';
import { TaskForm } from '../web/src/components/TaskForm.js';
import { renderSection, sectionsForStep, stepValue, type RenderCtx } from '../web/src/components/settings-schema.js';
import { WorkflowBuilder } from '../web/src/components/workflows/WorkflowBuilder.js';
import { cleanup, makeConfig, makeWorkspace, mountComponent } from './component-smoke-harness.js';

afterEach(cleanup);

const WORKFLOW = `name: w
description: d
steps:
  - id: implement
    uses: agent
    with: { prompt: implement, harness: claude }
`;

const WORKFLOW_UNKNOWN_HARNESS = WORKFLOW.replace('harness: claude', 'harness: mystery');

async function expandedHarnessSelect(text: string): Promise<HTMLSelectElement> {
  const host = await mountComponent(createElement(WorkflowBuilder, { text, issues: [], modelOptions: [], onChange: () => {} }));
  const toggle = host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
  await act(async () => toggle?.click());
  const labelled = [...host.querySelectorAll('label')].find((l) => l.textContent?.startsWith('Harness'));
  return labelled!.querySelector('select')!;
}

const optionPairs = (select: HTMLSelectElement) => [...select.options].map((o) => [o.value, o.textContent]);

describe('Harness display names', () => {
  it('gives every Harness id a display name distinct from the raw id', () => {
    for (const id of HARNESS_IDS) expect(harnessLabel(id)).not.toBe(id);
    expect(HARNESS_IDS.map(harnessLabel)).toEqual(['Claude', 'Codex', 'Copilot', 'OpenCode', 'Antigravity']);
  });

  it('returns an unknown Harness id as given', () => {
    expect(harnessLabel('mystery')).toBe('mystery');
  });

  it('offers every Harness in the workflow builder, with ids as values', async () => {
    const select = await expandedHarnessSelect(WORKFLOW);
    expect(optionPairs(select)).toEqual([
      ['', 'Default'],
      ['claude', 'Claude'],
      ['codex', 'Codex'],
      ['copilot', 'Copilot'],
      ['opencode', 'OpenCode'],
      ['antigravity', 'Antigravity'],
    ]);
  });

  it('still offers an unknown Harness already present in the YAML', async () => {
    const select = await expandedHarnessSelect(WORKFLOW_UNKNOWN_HARNESS);
    expect(optionPairs(select).at(-1)).toEqual(['mystery', 'mystery']);
    expect(select.value).toBe('mystery');
  });
});

const HARNESS = { command: 'run', args: [], env: {}, models: [{ id: 'm0' }], defaultModel: 'm0', cacheWarmSeconds: 300 };

const openCodeConfig = () => {
  const base = makeConfig();
  return { ...base, harnesses: { claude: HARNESS, opencode: HARNESS }, defaults: { ...base.defaults, harness: 'opencode' }, chat: { harness: 'opencode', model: 'm0' } };
};

const surfaceCtx = (surface: 'global' | 'workspace', overrides: Parameters<typeof makeWorkspace>[0] = {}): RenderCtx => {
  const config = openCodeConfig();
  const workspace = makeWorkspace(overrides);
  return surface === 'global'
    ? { surface, config, baseline: config, setConfig: () => {}, errors: {}, harnessPermissionModes: {}, channels: { list: [], onToggleEvent: () => {}, onCreated: () => {}, onDeleted: () => {} } }
    : { surface, config, workspace, pristineWorkspace: workspace, setWorkspace: () => {}, errors: {}, blockedByRunningTask: false, onRequestDelete: () => {} };
};

const STEPS = [
  { tab: 'execution', step: 'agent', field: 'harness' },
  { tab: 'general', step: 'chats', field: 'chat-harness' },
] as const;

describe('Harness display names in Settings', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ providers: [], models: [] })));
  });

  const mountStep = (ctx: RenderCtx, tab: (typeof STEPS)[number]['tab'], step: string) =>
    mountComponent(createElement('div', null, ...sectionsForStep(ctx.surface, tab, step).map((section) => renderSection(section, ctx).body)));

  it.each(STEPS)('names the Harnesses in the global $field picker', async ({ tab, step, field }) => {
    const host = await mountStep(surfaceCtx('global'), tab, step);
    expect(optionPairs(host.querySelector(`#settings-${field}`)!)).toEqual([['claude', 'Claude'], ['opencode', 'OpenCode']]);
    expect(host.textContent).not.toMatch(/\bopencode\b/);
  });

  it.each(STEPS)('names the inherited Harness for the Workspace $field', async ({ tab, step }) => {
    const host = await mountStep(surfaceCtx('workspace'), tab, step);
    expect(host.textContent).toContain('OpenCode');
    expect(host.textContent).not.toMatch(/\bopencode\b/);
  });

  it.each(STEPS)('names the Harnesses in an overridden Workspace $field picker', async ({ tab, step, field }) => {
    const host = await mountStep(surfaceCtx('workspace', { harness: 'copilot', chatHarness: 'copilot' }), tab, step);
    expect(optionPairs(host.querySelector(`#workspace-${field}`)!)).toEqual([
      ['claude', 'Claude'],
      ['opencode', 'OpenCode'],
      ['copilot', 'Copilot (not configured)'],
    ]);
    expect(host.textContent).not.toMatch(/\b(opencode|copilot)\b/);
  });

  it('names the default Harness beside its settings step', () => {
    expect(stepValue(surfaceCtx('global'), 'execution', 'agent')).toBe('OpenCode');
    expect(stepValue(surfaceCtx('workspace'), 'execution', 'agent')).toBe('OpenCode');
  });

  it('names the Harness in Model Option errors', () => {
    const option = { id: 'fast', model: 'missing', description: 'd' };
    expect(validateModelOption({ ...option, harness: 'opencode' }, [], openCodeConfig()).model).toBe("Model 'missing' is not in the OpenCode model catalog. A Model Option must name a Model the Harness offers.");
    expect(validateModelOption({ ...option, harness: 'copilot' }, [], openCodeConfig()).harness).toBe("Harness 'Copilot' is not configured. Configure it in Settings \u203a Integrations, or pick a different Harness.");
  });
});

describe('Harness display names in the Task form', () => {
  it('names the inherited Harness', async () => {
    const host = await mountComponent(createElement(TaskForm, { config: openCodeConfig(), task: null, workspace: makeWorkspace(), workspaceId: 1, onClose: () => {}, onSaved: () => {} }));
    expect(host.textContent).toContain('OpenCode \u00b7 Inherited from global default');
    expect(host.textContent).not.toMatch(/\bopencode\b/);
  });
});
