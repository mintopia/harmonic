export const HARNESS_IDS = ['claude', 'codex', 'copilot', 'opencode', 'antigravity'] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

export function isHarnessId(harnessId: string): harnessId is HarnessId {
  return (HARNESS_IDS as readonly string[]).includes(harnessId);
}

export const POD_HARNESS_IDS = ['claude', 'codex', 'copilot', 'opencode'] as const satisfies readonly HarnessId[];
export type PodHarnessId = (typeof POD_HARNESS_IDS)[number];

export function isPodHarness(harness: string): harness is PodHarnessId {
  return (POD_HARNESS_IDS as readonly string[]).includes(harness);
}

const HARNESS_LABELS: Record<HarnessId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  copilot: 'Copilot',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
};

export function harnessLabel(harness: string): string {
  const normalized = harness.trim().toLowerCase();
  return isHarnessId(normalized) ? HARNESS_LABELS[normalized] : harness;
}
