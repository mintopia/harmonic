import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HARNESS_IDS } from '../src/domain/harness.js';
import { HarnessGlyph } from '../web/src/components/HarnessGlyph.js';

const render = (harness: string | null) => renderToStaticMarkup(createElement(HarnessGlyph, { harness }));

const FALLBACK = render('not-a-harness');

describe('HarnessGlyph', () => {
  it.each(HARNESS_IDS)('draws a dedicated glyph for %s', (id) => {
    expect(render(id)).not.toBe(FALLBACK);
  });

  it('draws a distinct glyph per harness', () => {
    expect(new Set(HARNESS_IDS.map(render)).size).toBe(HARNESS_IDS.length);
  });

  it('matches harness ids case-insensitively', () => {
    expect(render('OpenCode')).toBe(render('opencode'));
  });

  it('falls back for unknown and null harnesses', () => {
    expect(FALLBACK).toContain('<rect');
    expect(render(null)).toBe(FALLBACK);
    expect(render('toString')).toBe(FALLBACK);
  });
});
