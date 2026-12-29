// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { HARNESS_IDS } from '../src/domain/harness.js';
import { providerLabel } from '../web/src/components/TaskIdentity.js';
import { WorkflowBuilder } from '../web/src/components/workflows/WorkflowBuilder.js';
import { cleanup, mountComponent } from './component-smoke-harness.js';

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
    for (const id of HARNESS_IDS) expect(providerLabel(id)).not.toBe(id);
    expect(HARNESS_IDS.map(providerLabel)).toEqual(['Claude', 'Codex', 'Copilot', 'OpenCode']);
  });

  it('returns an unknown Harness id as given', () => {
    expect(providerLabel('mystery')).toBe('mystery');
  });

  it('offers every Harness in the workflow builder, with ids as values', async () => {
    const select = await expandedHarnessSelect(WORKFLOW);
    expect(optionPairs(select)).toEqual([
      ['', 'Default'],
      ['claude', 'Claude'],
      ['codex', 'Codex'],
      ['copilot', 'Copilot'],
      ['opencode', 'OpenCode'],
    ]);
  });

  it('still offers an unknown Harness already present in the YAML', async () => {
    const select = await expandedHarnessSelect(WORKFLOW_UNKNOWN_HARNESS);
    expect(optionPairs(select).at(-1)).toEqual(['mystery', 'mystery']);
    expect(select.value).toBe('mystery');
  });
});
