export const HARNESS_IDS = ['claude', 'codex', 'copilot', 'opencode'] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

export function isHarnessId(harnessId: string): harnessId is HarnessId {
  return (HARNESS_IDS as readonly string[]).includes(harnessId);
}
