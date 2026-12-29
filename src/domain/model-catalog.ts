import { harnessLabel } from './harness.js';

interface CatalogEntry {
  id: string;
  subagentOnly?: boolean | undefined;
}

interface Catalog {
  models: readonly CatalogEntry[];
}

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

export function modelChoiceRefusal(
  harnesses: Readonly<Partial<Record<string, Catalog>>>,
  harnessId: string,
  model: string,
): string | null {
  return isSubagentOnly(harnesses[harnessId], model) ? subagentOnlyReason(harnessId, model) : null;
}

/** For a choice whose Harness is not known yet: refused only when every Harness listing the Model refuses it. */
export function unpinnedModelRefusal(harnesses: Readonly<Partial<Record<string, Catalog>>>, model: string): string | null {
  const listing = Object.keys(harnesses).filter((id) => harnesses[id]?.models.some((entry) => entry.id === model));
  const refusals = listing.map((id) => modelChoiceRefusal(harnesses, id, model));
  return refusals.every((refusal) => refusal !== null) ? (refusals[0] ?? null) : null;
}
