import { createElement, type ReactNode } from 'react';
import { isHarnessId, type HarnessId } from '../../../src/domain/harness.js';
import { toolChip } from '../ui.js';

const PROVIDER_LABELS: Record<HarnessId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  copilot: 'Copilot',
  opencode: 'OpenCode',
};

function el(type: string, props: Record<string, unknown>, ...children: ReactNode[]) {
  return createElement(type, props, ...children);
}

export function providerLabel(harness: string): string {
  const normalized = harness.trim().toLowerCase();
  return isHarnessId(normalized) ? PROVIDER_LABELS[normalized] : harness;
}

const CLAUDE_MODEL = /^(?:[\w.-]+\/)*(?:claude-)?(opus|sonnet|haiku)-(\d+)(?:[-.](\d{1,2}))?(?:-\d{8})?$/;

export function formatModelLabel(model: string): string {
  const normalized = model.toLowerCase();
  const claude = CLAUDE_MODEL.exec(normalized);
  if (claude) {
    const [, family = '', major = '', minor] = claude;
    return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}${minor === undefined ? '' : `.${minor}`}`;
  }
  return model;
}

export function ProviderChip({
  harness,
  compact = false,
  className = '',
}: {
  harness: string;
  compact?: boolean;
  className?: string;
}) {
  const label = providerLabel(harness);
  const modeClass = compact ? 'gap-1.5 pr-1.5 sm:pr-2' : 'gap-2';

  return el(
    'span',
    { className: `${toolChip} inline-flex items-center ${modeClass} ${className}`.trim(), title: label },
    label,
  );
}

const ROLE_SEPARATOR = ' · ';

export function formatModelKey(key: string): string {
  const at = key.indexOf(ROLE_SEPARATOR);
  return at < 0 ? formatModelLabel(key) : `${formatModelLabel(key.slice(0, at))}${key.slice(at)}`;
}

export function ModelLabel({ model, className = '' }: { model: string; className?: string }) {
  const label = formatModelLabel(model);
  if (label === model) return el('span', { className: `min-w-0 truncate font-data ${className}`.trim(), title: model }, model);
  return el(
    'span',
    { 'aria-label': model, className: `min-w-0 truncate ${className}`.trim(), title: model },
    el('span', { className: 'sr-only' }, model),
    el('span', { 'aria-hidden': 'true' }, label),
  );
}

export function TaskIdentity({
  harness,
  model,
  compact = false,
  className = '',
}: {
  harness: string;
  model: string;
  compact?: boolean;
  className?: string;
}) {
  return el(
    'span',
    { className: `flex min-w-0 items-center gap-2 ${className}`.trim() },
    createElement(ProviderChip, { harness, compact }),
    createElement(ModelLabel, { model, className: 'text-muted' }),
  );
}
