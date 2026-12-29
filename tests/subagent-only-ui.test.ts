// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../web/src/api.js';
import { HarnessCard } from '../web/src/components/HarnessSettings.js';
import { GlobalClassifierSettings } from '../web/src/components/GlobalClassifierSettings.js';
import { ModelOptionsEditor } from '../web/src/components/ModelOptionsEditor.js';
import { RetryDialog, type RetryBody } from '../web/src/components/RetryDialog.js';
import { validateModelOption } from '../web/src/components/model-option-model.js';
import { withUnofferedCurrent } from '../web/src/components/settings-fields.js';
import { SETTINGS_SCHEMA, renderSection, type RenderCtx } from '../web/src/components/settings-schema.js';
import { harnessChoices } from '../web/src/components/verification-override-model.js';
import type { HarnessConfig } from '../web/src/types.js';
import { cleanup, flush, makeConfig, mountComponent } from './component-smoke-harness.js';

const claude: HarnessConfig = {
  command: 'claude',
  args: [],
  env: {},
  models: [{ id: 'main-model' }, { id: 'helper-model', price: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.2 }, subagentOnly: true }, { id: 'big-model' }],
  defaultModel: 'main-model',
  cacheWarmSeconds: 300,
};
const config = makeConfig({ harnesses: { claude } });
const permissionModes = {};

const click = (el: Element) =>
  act(async () => {
    (el as HTMLElement).click();
    await flush();
  });
const optionValues = (el: Element | null) => [...(el?.querySelectorAll('option') ?? [])].map((o) => o.value);

beforeEach(() => {
  vi.spyOn(api, 'harnessProviders').mockResolvedValue({ providers: [{ id: 'p', label: 'P', authed: true }] });
  vi.spyOn(api, 'harnessModels').mockResolvedValue({ models: [{ id: 'helper-model' }, { id: 'discovered-model' }] } as Awaited<ReturnType<typeof api.harnessModels>>);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

describe('Subagent only Models in pickers', () => {
  it('leaves them out of Retry choices and lists them separately', () => {
    expect(harnessChoices(config).byId.claude).toEqual({ models: ['main-model', 'big-model'], defaultModel: 'main-model', subagentOnlyModels: ['helper-model'] });
  });

  it('leaves them out of the global classifier select', async () => {
    const host = await mountComponent(createElement(GlobalClassifierSettings, { config: makeConfig({ harnesses: { claude }, classifier: { ...makeConfig().classifier, enabled: true, backend: 'harness' } }), errors: {}, onChange: () => {} }));
    expect(optionValues(host.querySelector('#classifier-harness-model')).join()).not.toContain('helper-model');
    expect(optionValues(host.querySelector('#classifier-harness-model')).join()).toContain('main-model');
  });

  it('shows a current Subagent only value as a disabled, labelled option in the classifier select', async () => {
    const cfg = makeConfig({ harnesses: { claude }, classifier: { ...makeConfig().classifier, enabled: true, backend: 'harness', harness: 'claude', model: 'helper-model' } });
    const host = await mountComponent(createElement(GlobalClassifierSettings, { config: cfg, errors: {}, onChange: () => {} }));
    const option = [...host.querySelectorAll<HTMLOptionElement>('#classifier-harness-model option')].find((o) => o.textContent?.includes('helper-model'))!;
    expect(option.textContent).toContain('(Subagent only)');
    expect(option.disabled).toBe(true);
  });

  it('filters the Settings Model selects and flags a current Subagent only one', async () => {
    const cfg = makeConfig({ harnesses: { claude: { ...claude, defaultModel: 'helper-model' } }, defaults: { ...makeConfig().defaults, harness: 'claude' }, chat: { ...makeConfig().chat, harness: 'claude', model: 'helper-model' } });
    const ctx = { surface: 'global', config: cfg, baseline: cfg, errors: {}, setConfig: () => {}, harnessPermissionModes: {}, channels: { list: [], onToggleEvent: () => {}, onCreated: () => {}, onDeleted: () => {} } } as unknown as RenderCtx;
    for (const id of ['settings-default-model', 'settings-chat-model']) {
      const section = SETTINGS_SCHEMA.filter((s) => s.surfaces.includes('global')).find((s) => {
        try {
          return JSON.stringify(renderSection(s, ctx).body, (_k, v) => (typeof v === 'function' ? undefined : v)).includes(id);
        } catch {
          return false;
        }
      })!;
      const host = await mountComponent(createElement('div', null, renderSection(section, ctx).body));
      const options = [...host.querySelectorAll<HTMLOptionElement>(`#${id} option`)];
      expect(options.map((o) => o.value)).toEqual(['main-model', 'big-model', 'helper-model']);
      expect(options.at(-1)).toMatchObject({ disabled: true, textContent: 'helper-model (Subagent only)' });
      await cleanup();
    }
  });

  it('withUnofferedCurrent labels a Subagent only value, not "not in models list"', () => {
    expect(withUnofferedCurrent([], 'x', 'subagentOnly')).toEqual([{ value: 'x', label: 'x (Subagent only)', disabled: true }]);
    expect(withUnofferedCurrent([], 'x', 'unlisted')).toEqual([{ value: 'x', label: 'x (not in models list)' }]);
  });

  it('hides them from the Model combobox, including discovered ones', async () => {
    const host = await mountComponent(createElement(ModelOptionsEditor, { items: [], config, errors: {}, onChange: () => {} }));
    await click([...host.querySelectorAll('button')].find((b) => b.textContent === '+ Add Model Option')!);
    const provider = host.querySelector<HTMLSelectElement>('#model-option-model-provider')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(provider, 'p');
      provider.dispatchEvent(new Event('change', { bubbles: true }));
      await flush();
    });
    const input = host.querySelector<HTMLInputElement>('[role=combobox]')!;
    await act(async () => {
      input.focus();
      await flush();
    });
    const texts = [...host.querySelectorAll('[role=option]')].map((o) => o.textContent);
    expect(texts.some((t) => t?.includes('discovered-model'))).toBe(true);
    expect(texts.some((t) => t?.includes('main-model'))).toBe(true);
    expect(texts.some((t) => t?.includes('helper-model'))).toBe(false);
  });

  it('refuses a Model Option on a Subagent only Model, naming the Model and the reason', () => {
    const errors = validateModelOption({ id: 'x', harness: 'claude', model: 'helper-model', description: 'd' }, [], config);
    expect(errors.model).toContain("'helper-model'");
    expect(errors.model).toContain('Subagent only');
  });
});

describe('Retry dialog with a Task on a Subagent only Model', () => {
  const task = { id: 9, harness: 'claude', model: 'helper-model', routing: null };

  it('does not list it and retries on the Harness default Model', async () => {
    const retry = vi.fn(async (_body: RetryBody) => {});
    const host = await mountComponent(
      createElement(RetryDialog, { task, onClose: () => {}, onDone: () => {}, retry, loadPreview: async () => ({ available: false as const }), loadRoute: async () => harnessChoices(config) }),
    );
    await click(host.querySelector('#retry-route')!);
    expect([...host.querySelectorAll('[role=option]')].some((o) => o.textContent?.includes('helper-model'))).toBe(false);
    await click(host.querySelector('#retry-route')!);
    const submit = [...host.querySelectorAll('button')].filter((b) => b.textContent === 'Retry').at(-1)!;
    await click(submit);
    expect(retry).toHaveBeenCalledWith({ guidance: '', startNow: false, harness: 'claude', model: 'main-model' });
  });
});

describe('Catalog editor Subagent only column', () => {
  function Card() {
    const [harness, setHarness] = useState(claude);
    return createElement(HarnessCard, { id: 'claude', harness, baseline: claude, fieldErrors: {}, permissionModes, onChange: (next: HarnessConfig) => {
        record(next);
        setHarness(next);
      } });
  }
  let latest = claude;
  const record = (next: HarnessConfig) => {
    latest = next;
  };
  const box = (host: HTMLElement, id: string) => host.querySelector<HTMLInputElement>(`[aria-label="Subagent only: ${id}"]`)!;

  it('reflects the marked Models', async () => {
    const host = await mountComponent(createElement(Card));
    expect(box(host, 'helper-model').checked).toBe(true);
    expect(box(host, 'main-model').checked).toBe(false);
  });

  it('sets the flag on check and removes the key on uncheck, reading as unmodified', async () => {
    const host = await mountComponent(createElement(Card));
    await click(box(host, 'big-model'));
    expect(latest.models.find((m) => m.id === 'big-model')).toEqual({ id: 'big-model', subagentOnly: true });
    expect(host.textContent).toContain('Revert');
    await click(box(host, 'big-model'));
    expect(latest.models.find((m) => m.id === 'big-model')).toStrictEqual({ id: 'big-model' });
    expect('subagentOnly' in latest.models[2]!).toBe(false);
    expect(host.textContent).not.toContain('Revert');
  });

  it('keeps a marked Model out of the default Model select except as a disabled invalid current value', async () => {
    const host = await mountComponent(createElement(Card));
    const select = host.querySelector('#harness-claude-default-model');
    expect(optionValues(select)).toEqual(['main-model', 'big-model']);
    await click(box(host, 'main-model'));
    const current = [...host.querySelectorAll<HTMLOptionElement>('#harness-claude-default-model option')].find((o) => o.value === 'main-model')!;
    expect(current.textContent).toBe('main-model (Subagent only)');
    expect(current.disabled).toBe(true);
  });
});
