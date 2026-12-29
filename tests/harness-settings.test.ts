import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { baselineConfig } from '../src/config.js';
import { HarnessCard } from '../web/src/components/HarnessSettings.js';

const permissionModes = {
  claude: { modes: { auto: 'Auto', bypassPermissions: 'Bypass Permissions' }, defaultMode: 'auto' },
  copilot: { modes: { auto: 'Auto', bypassPermissions: 'Bypass Permissions' }, defaultMode: 'auto' },
};

function renderCards(config: ReturnType<typeof baselineConfig>): string {
  return Object.entries(config.harnesses)
    .map(([id, harness]) =>
      renderToStaticMarkup(
        createElement(HarnessCard, { id, harness, baseline: harness, fieldErrors: {}, permissionModes, onChange: () => {} }),
      ),
    )
    .join('');
}

describe('Harness settings permission mode', () => {
  it('shows adapter-labelled modes only for configurable Harnesses', () => {
    const config = baselineConfig();
    const html = renderCards(config);

    expect(html).toMatch(/id="harness-claude-permission-mode"[^>]*><option value="auto" selected="">Auto<\/option>/);
    expect(html).toContain('id="harness-copilot-permission-mode"');
    expect(html).toContain('>Auto</option>');
    expect(html).toContain('>Bypass Permissions</option>');
    expect(html).not.toContain('id="harness-codex-permission-mode"');
    expect(html).not.toContain('id="harness-opencode-permission-mode"');
    expect(html).not.toContain('id="harness-antigravity-permission-mode"');
  });

  it('ships Antigravity with agy acp and its 21 selectable, effort-suffixed Model ids', () => {
    const { antigravity } = baselineConfig().harnesses;

    expect(antigravity).toMatchObject({ command: 'agy', args: ['acp'], defaultModel: 'gemini-4-neon-high', cacheWarmSeconds: 300 });
    expect(antigravity.models.filter((m) => !m.subagentOnly).map((m) => m.id)).toEqual([
      'gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh',
      'gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high',
      'gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh',
      'gemini-helium-low', 'gemini-helium-medium', 'gemini-helium-high', 'gemini-helium-xhigh',
      'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high',
      'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high',
    ]);
    expect(antigravity.models.find((m) => m.id === 'gemini-4-neon-high')?.price).toEqual({ input: 3, output: 15, cacheRead: 0.15, cacheWrite: 3.75 });
    expect(antigravity.models.find((m) => m.id === 'claude-sonnet-5-5-low')?.price).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
  });

  it('renders the persisted mode as selected', () => {
    const config = baselineConfig();
    config.harnesses.claude.permissionMode = 'bypassPermissions';
    const html = renderCards(config);

    expect(html).toMatch(/id="harness-claude-permission-mode"[^>]*><option value="auto">Auto<\/option><option value="bypassPermissions" selected="">Bypass Permissions<\/option>/);
  });
});
