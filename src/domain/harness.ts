export const HARNESS_IDS = ['claude', 'codex', 'copilot', 'opencode'] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

export function isHarnessId(harnessId: string): harnessId is HarnessId {
  return (HARNESS_IDS as readonly string[]).includes(harnessId);
}

const HARNESS_LABELS: Record<HarnessId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  copilot: 'Copilot',
  opencode: 'OpenCode',
};

export function harnessLabel(harness: string): string {
  const normalized = harness.trim().toLowerCase();
  return isHarnessId(normalized) ? HARNESS_LABELS[normalized] : harness;
}
