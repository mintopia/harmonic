# Decision: Antigravity harness

Status: accepted
Date: 2026-12-29

Current status (2026-12-29): Decisions 1 to 3 and 8 are implemented by #1065: the `antigravity`
Harness, the per-spawn arguments hook that adds `--dangerously-skip-permissions` to
unattended Attempts only, and the 21 priced Models. Decision 7 is implemented for
local runs by #1069, decision 4 by #1067, decision 5 by #1066, and decision 6 by #1068.
Kubernetes support remains, which includes the pod credential in decision 7.

## Context

Google's Antigravity CLI (`agy`) ships its own ACP server, `agy acp`, so it
fits ADR-0005 without an adapter package. Tests against `agy` 1.5.19 found
five differences that need a decision:

- None of its ACP modes (`default`, `accept-edits`, `auto`, `plan`) approves
  everything, and an unattended Attempt stops on any permission request.
- Reasoning effort is part of the model id (`gemini-4-neon-high`).
- Subagents can run on models that the main agent cannot be given.
- With an invalid API key it sends the error as an agent message and ends the
  turn as `end_turn`, which looks like success.
- `GEMINI_API_KEY` alone does not log it in; ACP `authenticate` with
  `gemini-api-key` does, for that process only.

## Decision

1. **Antigravity is the fifth Harness**: id `antigravity`, command `agy acp`,
   available wherever the other four are. The set stays defined in code.
2. **Unattended Attempts are spawned with `--dangerously-skip-permissions`.**
   The Adapter gains a per-spawn arguments hook, because the flag must not
   reach Conversations, which still ask. There is no operator setting.
3. **Each effort is its own Model.** The baseline lists the 15 Gemini and 6
   Claude ids, priced at published API rates, with `gemini-4-neon-high` as the
   default. The two Orchestrator models are left out because no published price
   was found. There is no runtime discovery.
4. **A catalog entry can be marked Subagent only.** It is priced, hidden from
   pickers, and rejected wherever a Model is chosen. `agy` 1.6.5 records
   `gemini-3.5-flash-lite`, `gemini-4-hydrogen-tiered-high` and
   `gemini-helium-tiered-xhigh` for its `flash_lite`, `flash` and `pro`
   Subagent tiers. `gemini-4-hydrogen-tiered-xhigh` was the `pro` tier in
   earlier sessions. The tiered ids are priced as their base models.
5. **Usage and transcripts come from the native `transcript.jsonl` files**,
   Subagents included. The totals sent over ACP omit Subagent tokens.
6. **A turn fails when its last message starts with `⚠ agent executor error:`
   and the native transcript has no such reply.** If the transcript cannot be
   read, the message alone is enough. The Attempt then fails with
   Antigravity's message, under the normal retry rules. `agy` 1.6.5 gives each
   message the id `step-N`, and a real reply is the transcript row with
   `step_index` N. A message without that id is matched by its text.
7. **An API key is used only when chosen**: always in pods, and locally only
   when `GEMINI_API_KEY` is set in the Harness's own settings. A key inherited
   from the machine's environment is ignored, so local runs do not move from a
   subscription to paid billing unnoticed.
8. **Steering uses the existing turn-boundary queue** (ADR-0005), because
   Antigravity has no `_session/steering`.

## Alternatives considered

- **`auto` mode for unattended Attempts**: it can still ask, which stops the
  Attempt.
- **The flag in the baseline arguments**: Conversations would lose their
  prompts.
- **Steering through a second prompt during a turn**: it works, but the first
  prompt then returns early, which affects usage, pause and settling.
- **Community ACP bridges**: unnecessary now that `agy acp` exists.

## Consequences

- Recognising a failed turn depends on message text that Google may change.
  Only the invalid-key case has been observed.
- The baseline needs editing when Google adds or renames models.
- Kubernetes support ships separately. Until then, choosing Antigravity on a
  Kubernetes Execution Target is refused with a clear message.

## Supersedes

None. Amends ADR-0025 (four Harnesses become five), ADR-0022 (the Subagent
only marker on catalog entries) and ADR-0056 (a pod credential for
Antigravity).
