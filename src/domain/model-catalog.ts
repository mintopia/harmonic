import { harnessLabel } from './harness.js';

interface CatalogEntry {
  id: string;
  subagentOnly?: boolean | undefined;
}

interface Catalog {
  models: readonly CatalogEntry[];
}

/** The Models that can be chosen: every entry except the Subagent only ones (ADR-0061). */
export function selectableModels<T extends CatalogEntry>(harness: { models: readonly T[] } | undefined): T[] {
  return (harness?.models ?? []).filter((entry) => !entry.subagentOnly);
}

export function isSubagentOnly(harness: Catalog | undefined, model: string): boolean {
  return harness?.models.some((entry) => entry.id === model && entry.subagentOnly) ?? false;
}

/** Must stay free of `'; '`: the settings form splits `path: message` pairs on it. */
export function subagentOnlyReason(harnessId: string, model: string): string {
  return `Model '${model}' is Subagent only: the ${harnessLabel(harnessId)} Harness runs it for its own Subagents, so it cannot be chosen`;
}

/** Why `model` cannot be chosen on `harnessId`, or null when it can. */
export function modelChoiceRefusal(
  harnesses: Readonly<Partial<Record<string, Catalog>>>,
  harnessId: string,
  model: string,
): string | null {
  return isSubagentOnly(harnesses[harnessId], model) ? subagentOnlyReason(harnessId, model) : null;
}
