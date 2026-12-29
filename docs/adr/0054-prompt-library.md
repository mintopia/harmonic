# Decision: The Prompt Library replaces Prompt Fragments and Prompt Anatomy

Status: accepted
Date: 2026-10-30

Amended 2026-11-01 (#967): the ten higher-level engine prompts that the settings registry marks overridable (`drivePrompt`, `driveUnattendedReminder`, `driveContinuePrompt`, `taskPrompt`, `pauseMessage`, `driveCommitNudge`, `mergeConflictPrompt`, `mergeEpicConflictPrompt`, `mergeEpicRefreshPrompt`, `verifyEpicResolveSuffix`) may be overridden per Workspace and inherit the global text otherwise. This replaces only the "No per-Workspace" clause below for those keys; Prompt Library entries stay global and per-Ticket text stays out.

Amended 2026-11-12: seven of those ten have no runtime reader (workflow steps resolve prompts from the Library, ADR-0053), so per-Workspace overrides of `drivePrompt`, `driveUnattendedReminder`, `driveContinuePrompt`, `taskPrompt`, `driveCommitNudge`, `mergeConflictPrompt` and `verifyEpicResolveSuffix` are removed from the settings UI, registry and API. Only `pauseMessage`, `mergeEpicConflictPrompt` and `mergeEpicRefreshPrompt` stay overridable per Workspace. Stored values are left on disk untouched (ADR-0055 two-release rule), ignored at runtime and read only by the settings-to-workflow migrations. The global texts remain: they feed the Library `edited-*` and converted entries.

Amended 2026-11-18 (#984): the editor no longer has a Duplicate step. An operator edits a bundled prompt in place; Save asks for a code (default `<code>-copy`, a taken code refused) and creates an operator prompt from the edited text. The bundled entry stays unchanged and read-only in the store. This replaces only the "Duplicate makes an editable copy" wording below.

Amended 2026-11-18 (#983): an operator entry can be renamed. A prompt's identity is its code, so rename moves the entry and rewrites every `${{ prompts.<code> }}` include and every workflow step `with.prompt` or `with.continuePrompt` naming it. Bundled entries are not renamed (save an edit as a new prompt first), nor are the converted entries the engine reads under a fixed code. Pinned workflow versions keep the old code.

Amended 2026-11-18 (#985): the editor shows a composed prompt's direct includes as editable regions, each with its own Save, and collapses the raw source. Saving an operator include updates it in place. Saving a bundled include creates an operator copy (named as for any bundled save) and repoints the composing prompt's `${{ prompts.<code> }}` at the copy: stored at once for an operator parent, or as an unsaved edit of a bundled parent, which then forks on its own Save. The bundled include is never changed.

Amended 2026-12-29 (#1055): saving an edited engine fragment defaults to the code the engine reads in its place (`<code>-edited`, or `<code>-migrated` for the older Critic and conflict fragments) instead of `<code>-copy`, and the dialog says so. Under `<code>-copy` the edit was never sent. If that code is taken, the default is still `<code>-copy`. Includes edited inside another prompt keep `<code>-copy`, because saving repoints the parent. Two fragments, `childRepos` and `criticChildRepos`, are appended by the engine to agent and critic steps of a Task with Child Repos (ADR-0060).

Prompts become entries in a **Prompt Library**: named prompts, each with a
code and a description. A Task Execution Workflow step (ADR-0053) uses a prompt
by its code or as literal text, and a prompt can include another by code. The
order in which prompt text is put together moves out of code and into the
workflow's steps. Supersedes ADR-0047 and ADR-0050.

## Context

ADR-0047 made every assembled piece of prompt text an editable Prompt Fragment,
and ADR-0050 declared, in `src/domain/prompt-anatomy.ts`, which Fragments and
templates make up each kind of Resolved Prompt and in what order. Both assume
Harmonic owns the process and the operator edits text inside fixed slots. With
Task Execution Workflows the operator owns the process: which agent turns and
Critics run, and with what prompt. A fixed anatomy per prompt kind no longer
matches a process the operator writes, and a Fragment can only appear where
the anatomy put it.

## Decision

- **A Prompt Library of named prompts.** Each entry has a code and a
  description of what it is for.
- **A step uses a prompt by code or by literal text** written into the step.
- **Prompts include prompts.** A prompt includes another by code,
  `${{ prompts.code }}`, so shared text is defined once. An include cycle is
  refused at save.
- **No per-Workspace or per-Ticket prompt text.** A Workspace or Ticket that
  needs different wording chooses a different prompt or workflow, or passes
  values through `vars:`.
- **Bundled prompts are read-only.** They ship with Harmonic; Duplicate makes
  an editable copy, as for bundled workflows (ADR-0053).
- **Prompt Fragments and Prompt Anatomy are removed.** The ordering in
  `src/domain/prompt-anatomy.ts` moves into workflow steps: a step states its
  whole prompt.
- **One exception: the Critic's safety guard.** The engine appends the
  Critic's read-only restraint and its JSON verdict contract. The engine
  parses the reply against the contract, and the restraint keeps a Critic
  from changing the work it judges. Neither is a Prompt Library entry and
  neither is editable.
- **Critics are not a separate library.** A critic step names its prompt the
  same way as any agent step.
- **Resolved Prompts stay visible.** ADR-0047's rules carry forward unchanged:
  every Resolved Prompt sent to a Session is archived and shown at its point in
  the transcript, read from the Archive (ADR-0044), and editing a prompt affects
  the next execution, never one already sent. The Route Classifier's
  instructions (ADR-0052) become a Prompt Library entry under the same rule.

## Considered Options

- **Keep Prompt Fragments and Prompt Anatomy, and let steps reference prompt
  kinds.** Rejected: the anatomy fixes order and inclusion in code, which is
  exactly what a Task Execution Workflow hands to the operator.
- **Keep the verdict contract editable behind a marker gate** (ADR-0047 §2).
  Rejected: the contract is the parser's interface, not prompt wording.
  Appending it from the engine removes a class of bad saves.
- **Make the read-only restraint a bundled, duplicable prompt.** Rejected: it
  is a safety guard on every Critic, so it stays with the verdict contract.
- **Per-Workspace or per-Ticket prompt text overrides**, layered as ADR-0047
  Fragments were. Rejected: a different prompt, a different workflow, or
  `vars:` covers the need without a second override system.

## Consequences

- The Settings Prompts tab generated from the anatomy (ADR-0050), its compiled
  preview and its drift and coverage tests go away; the Prompt Library editor
  replaces them.
- Edited Fragments become Prompt Library entries during migration (ADR-0055).
- ADR-0047's amendment to ADR-0003, which made the restraint and the verdict
  contract editable, is reversed: both are engine-appended again. ADR-0003's
  malformed-output → `inconclusive` backstop stays.
- Prompt text has one home per entry; there is no override layering to
  inspect when a Resolved Prompt looks wrong.
- Includes make a prompt's sent text differ from what its entry shows; the
  Resolved Prompt in the transcript remains the record of what was sent.

## Supersedes

ADR-0047 and ADR-0050. ADR-0047's visibility rule (Resolved Prompts archived,
shown in the transcript, read from the Archive, editing never rewrites
history) is restated above and remains in force.
