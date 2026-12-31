# Harmonic

A web application running inside a Coder workspace that executes autonomous
agent Tickets by driving agent Harnesses over ACP.

## Language

### Workspaces

**Workspace**:
A named Working Directory (a repo root), unique by absolute path — the
container for a board of Tasks and Conversations bound to that directory,
its own execution settings (Task defaults, Auto-Runner, Tracker, Drive), and
its own Tracker poll loop. One Harmonic instance hosts many; there is always
at least one, and the last cannot be deleted. Deleting one is guarded (no
in-flight work) and cascades to its Tasks, Attempts, and Conversations.
_Avoid_: project, repo, context

**Home Repo**:
A **Workspace** whose directory is a git repository with other independent git
repositories checked out inside it. It has one board and one Resolved Tracker,
its own; its Tasks can change its **Child Repos**.
_Avoid_: meta-repo, agent repo, monorepo, parent repo

**Child Repo**:
A git repository checked out inside a **Home Repo**, with its own history,
remote and base branch. It is not a submodule, and the Home Repo does not track
its files.
_Avoid_: submodule, nested repo, sub-repo, project

**Scope**:
Whether a view is bound to one Workspace or to the whole instance. Two values:
**Workspace scope** (the default — every page reads only the active Workspace)
and **Global scope** (pages aggregate across all Workspaces at once, for
monitoring many Workspaces together). Scope is chosen in the Workspace switcher,
where **Global** sits as a peer to the Workspace rows, and it drives which
navigation entries and which pages are shown. A page that has no Global form
falls back to the Dashboard; a Global page with no per-Workspace form falls back
to the Workspace's Board when scope returns to a Workspace.
_Avoid_: view mode, level, context

**Global scope**: see **Scope**.

**Dashboard**:
The Global-scope home — an instance-wide overview shown when the current page has
no Global form. Exists only in Global scope.

**Workspace Color**:
A contrast-safe color assigned to each Workspace (auto-picked from a curated
palette at creation, editable in Workspace Settings), best-effort unique. With
the Workspace's first initial it forms the **Workspace badge** used to tell
Workspaces apart wherever they mix — the Workspace switcher and every Global-scope
list (Tickets column, Timeline event tag).

**Host Ceiling**:
The global cap on total concurrent Attempts across all Workspaces — the host's
safety limit that a Workspace's own concurrency cap can never breach.
_Avoid_: machine ceiling (renamed), global cap

**Setting Override**:
An overridable setting resolves through three layers — **Baseline** (shipped
defaults) → **Global** (the operator's sparse patch over baseline) →
**Workspace** (a sparse patch over the resolved global): `Workspace value ??
merge(Baseline, Global patch)` at read time. Each layer stores only what it
changes; an untouched field renders **muted** and *tracks the layer beneath it*
as that layer ships new defaults, while an overriding value renders unmuted with
a *modified* mark and a *revert* control — per-field, plus a top-level revert to
distributed. Global-only settings (Harnesses and their Model catalogs,
Notification Channels, Permission Rules, API Keys, the Drive Prompt, the Host
Ceiling) have no Workspace form; Workspace-only settings (name, Working
Directory, Tracker enable/interval, Auto-Runner enable) have no global form. The
baseline is a shipped `baseline.yaml`; the operator + Workspace patches live in
`settings.yaml` (ADR-0009, ADR-0022).
_Avoid_: setting, config value

**Baseline** (adjective: **distributed**):
The bottom configuration layer — the defaults Harmonic *ships*, held in an
in-repo `baseline.yaml` validated at boot, the single source of every default
(so a default with no baseline home — a **magic string** — is a defect). The
Global layer is a sparse patch merged onto it; **revert to distributed** drops
that patch, and a field is **Modified** exactly when it differs from the layer
beneath it. Collections in the patch (a Harness's Model catalog, price/context
overrides) **merge by id** — add, per-field override, or *tombstone* an entry —
so untouched entries keep tracking baseline additions. (ADR-0022.)
_Avoid_: default config, factory settings, seed (it is the shipped baseline, not
a one-time seed)

### Tickets

**Task** (synonym: **Ticket**):
The board unit of autonomous work — a prompt plus execution settings (Harness,
model, Working Directory, Isolation Mode) that moves through the lifecycle,
native or mirrored. One concept, two names: "Ticket" is its tracker-facing
flavour, and both are used interchangeably. The Task owns its branch and
worktree, and is worked in that one branch by a loop of Attempts. Governed by
ADR-0001.
_Avoid_: job, item, run (deleted concept)

**Attempt**:
One run of a Ticket's Task Execution Workflow, like a GitHub Actions run, and
the single execution noun: it carries the Session it prompts over, Usage, Cost,
guardrail scoping, the transcript locator, and its list of Step runs, ending at
a verdict. A start or a Retry creates an Attempt; Accept and Resume continue
the same one. A failed verdict — command fail, critic reject, or
`inconclusive` — loops into the next **Pass** of the workflow's `attempts:`
block inside the same Attempt and worktree; the block's `max` reached →
*escalated*. The Attempt is the history unit on the Ticket page, shown as a
header (state, cost, duration, model), a Pass selector, and its Step runs as
ordered, expandable rows (ADR-0059). A commit-your-work nudge increments
nothing. The system never creates a new Ticket in response to failure. Crash
recovery reasons about Attempts directly. An Epic is workable too — see Epic
Attempt (ADR-0028, ADR-0057).
_Avoid_: retry, reattempt (use Retry for the operator action, Pass for the
loop iteration); run, phase, candidate, self-heal (deleted concepts, ADR-0001)

**Pass**:
One iteration of a workflow's `attempts:` block inside one Attempt, numbered
from 1 and stored as `workflow_step_runs.attempt`, surfaced as `pass`. A failed
Pass starts the next; `max` Passes exhausted → *escalated*. The Attempt view
shows a Pass selector only when more than one Pass ran.
_Avoid_: attempt (that is the whole run), iteration, round

**Step run**:
One execution of one workflow step within an Attempt, recorded in
`workflow_step_runs`, the only step record. It has an outcome (none while
running), summary, outputs, and for agent and critic steps its Session,
harness, model and usage. Its kind follows the step's action: rebase, agent,
check (`run`, `command`, `post-merge-check`), marker (`verify`), critic,
publish (`merge`, `open-pr`, `artifact`), tracker (`close-ticket`, `comment`),
cleanup. A Task's `currentStep` is its running Step run (ADR-0059).
_Avoid_: step (alone, for the record), phase, stage

**Activity Event**:
One ACP `session/update` (message chunk, thought, tool call, plan update)
rendered in the Activity/transcript views. The stream is **never persisted
in the DB**: it is parsed on demand from the harness's native transcript via
the persisted locator, falling back to the Task's **Archive** copy when the
native file is gone; the DB keeps only tool-call aggregates and small
structured facts (ADR-0007).
_Avoid_: log line, message, run event (pre-reset name)

**Fact**:
A small, immutable recorded signal an Attempt emits (agent-finish, verdicts,
guardrail trips, lifecycle transitions) that routing derives from: every
lifecycle transition is a deterministic function of recorded Facts — agent
judgment lives inside agent and critic Step runs, never in routing.
_Avoid_: event (that is the Activity Event stream), log line, marker

**Blocker**:
A directed edge between Tickets, stored one-to-many: the dependent is
ineligible for pickup while it has any open Blocker. Native dependencies and
mirrored tracker blocked-by relations are both written as the same edges.
Blocked-ness is always **derived** from the open-Blocker count — never a
stored state — so it cannot go stale. An **Epic Hold** counts toward the
open-Blocker count but is not an edge.
_Avoid_: dependency, prerequisite, parent

**Epic Hold**:
The derived rule that an Epic's own blocked-by links gate its Members: no Member
of the Epic (or of a child Epic) is agent-workable while any blocker is
unsatisfied. An Epic blocker is satisfied once it is integrated (merged into
base or completed in place; closing alone is not enough); a Task blocker once
that Task is done. Running Members are not interrupted, and a manual start
bypasses the hold as it bypasses Task-level Blockers. Never stored and never
written to Task dependency edges (ADR-0051).
_Avoid_: epic dependency, epic lock

**Priority**:
A per-Ticket rank (high / normal / low) used only by the Auto-Runner's pick
order; ties break FIFO by creation time.

**Delete**:
Permanently remove a Task, along with its Attempts, Usage, and Dependency edges — distinct from Cancel, which keeps the record. Allowed only when the Task is not running. A native Task is removed outright; a mirrored Task is Dismissed (see below) so a re-poll cannot resurrect it. Its former dependents are re-derived (blocked → ready). Governed by ADR-0004.
_Avoid_: cancel (Cancel keeps the record; Delete removes it).

### Task id vs tracker ref

**Task id**:
The database primary key of a Task — what `finish_task` / `escalate_task` take as `taskId` and `GET /api/tasks/:id` uses. Rendered `T-<id>` in compact identifier slots (board row, graph node, table cell) and `Task <id>` in prose and dialog titles, never a bare `#`. The formatter lives in `web/src/id-format.ts`.

**Tracker ref**:
The opaque, tracker-scoped key of the issue a mirrored Task resolves — a GitHub, GitLab, Forgejo or Local Markdown number (`185`) or a Jira key (`PROJ-185`). Harmonic never parses or orders it; only the owning tracker adapter knows its shape and how to render it (`#185`, `PROJ-185`). Distinct from task id (issue #192). It is what `/implement <ref>` takes as the argument. Where both appear on the Ticket header, both show disambiguated: `Task 174 · issue #185`.
_Avoid_: issue number, ticket id

### Tracker mirroring

**Code Repository**:
Where a Workspace's branches, PRs/MRs and Merges go — **GitHub**, **GitLab**,
**Forgejo**, or **git** (push-only for hosts with no PR API). Detected from the
repo's `origin` remote (github.com, gitlab.com, otherwise a host that answers
Forgejo's version endpoint or GitLab's web manifest); git is never detected and needs an explicit
override. Overridable per Workspace. Independent of the Resolved Tracker: a Jira
Workspace still has a Code Repository, and a Forgejo Workspace usually has the
same host for both. In a **Home Repo**, each **Child Repo** has its own.
_Avoid_: code host, git provider, remote

**Configured Tracker**:
The Workspace's explicit issue-tracker choice — a kind (**GitHub**, **GitLab**,
**Forgejo**, **Jira**, **Local Markdown**) plus that kind's settings (host,
project, auth mode, status transitions) — or unset. Always wins over the
Detected Tracker when set.
_Avoid_: tracker override, provider

**Detected Tracker**:
What the repo itself names in `docs/agents/issue-tracker.md`, read at poll
time. Unset when the file is absent or names nothing Harmonic knows.
_Avoid_: declared tracker, repo tracker

**Resolved Tracker**:
Which issue tracker a Workspace actually mirrors, and the settings that reach
it. Resolved at poll time in strict precedence: Configured Tracker, else
Detected Tracker, else the Code Repository when it is also an issue tracker
(GitHub, GitLab, Forgejo), else none. Surfaced read-only on the Workspace
together with which source won, so the operator can see what will be
mirrored, or why nothing can be (nothing configured, detected, or inferable;
an unsupported name; an unreachable host). The API's `resolvedTracker` reports
the kind and the winning source (`configured`, `detected`, or
`code-repository`). A resolution failure stops the
poll loop from starting rather than erroring every cycle.
_Avoid_: tracker type, provider

**Triage Labels**:
The label strings a Resolved Tracker uses for the roles Harmonic acts on —
agent-ready, human-only, epic, wayfinder map. Resolved per Workspace in the
same precedence shape as the tracker: the Workspace's explicit label settings,
else the repo's `docs/agents/triage-labels.md` role table (canonical label in
column one, this tracker's label in column two), else the instance defaults
(`ready-for-agent`, `ready-for-human`, `epic`, `wayfinder:map`). Each role
resolves independently.
_Avoid_: hard-coded labels, label names

**Routing Label**:
An operator-defined tracker label that picks a mirrored Ticket's execution
settings — today a **Harness + Model** pair (e.g. `reasoning` → Claude, Opus
5.5); the set of settings a Routing Label may carry can grow. Defined globally
as an **ordered list** that a Workspace overlays additively — it may reorder or
disable global entries and add its own, never edit a global one; a label is
unique within the resolved list. When an issue
carries several, the first in the list wins, and the Ticket shows which label
decided. Labels match case-insensitively. Precedence: an operator's explicit
setting on the Ticket, then the Routing Label, then the Route Classifier, then
the Workspace default, then the global default. All-or-nothing: a Routing Label applies only when the operator
has set neither Harness nor Model on the Ticket; setting either disables the route
entirely. Re-resolved at every Attempt start, so relabelling an
escalated Ticket retries it on the new route; an Attempt in flight is never
re-routed. A route whose Harness is unavailable escalates the Ticket rather
than falling back. An Epic is routed by its own labels. Critics are never
routed: a Critic always has its own Harness and Model, with no fallback to the
Workspace or global default. Distinct from Triage Labels, which mark workflow roles, not execution
settings. Native Tasks carry no labels, so are never routed. (ADR-0049.)
_Avoid_: agent label (an Agent is a running Session, not a configured choice),
harness label, model label, profile

**Route Classifier**:
An AI decision that picks a Ticket's Harness + Model when neither the operator
nor a Routing Label has. It reads the Ticket (title, description, labels) and
its history (Attempt number, the previous Attempt's verdict and failure
reason) and chooses one **Model Option**, giving a one-line reason. Backed
by a TypeSafe decision model, an OpenAI-compatible endpoint, or a configured
Harness. Re-run at every Attempt start, so it can move a failing Ticket to a
stronger Model or another Harness (a Harness change starts a cold Session).
If it cannot decide, it abstains and the Workspace default applies, visibly in
Activity. Its Cost is counted on the Attempt it routed. Critics are never
classified.
_Avoid_: router, model picker, auto-routing

**Model Option**:
One operator-defined choice the Route Classifier may pick: a Harness + Model
with a description of when it fits ("cheap, small fixes"), identified by a
short code (e.g. `opus-deep`). The Route Classifier never picks outside the
list, and a Task Execution Workflow step may name an option by its code.
Defined globally as a list that a Workspace overlays additively, like Routing
Labels; a Ticket may override an existing option for itself. A code resolves
Ticket first, then Workspace, then global.
_Avoid_: route candidate, profile, tier, preset

**Secret**:
A per-Workspace named credential (a Forgejo token, a Jira API token) stored
encrypted at rest and never readable back through the API or UI — only
"set" / "not set", replace, and clear. Tracker settings refer to a Secret by
name; the Secret is what the adapter authenticates with.
_Avoid_: token field, password, credential setting

**Origin**:
Whether a Task was authored in Harmonic (**native**) or is a 1:1 projection
of a tracker issue (**mirrored**). One board carries both; only the origin
differs.
_Avoid_: source, kind

**Mirrored Task**:
A Task bound 1:1 to a tracker issue by a tracker ref. The tracker owns its
shape (prompt, blocking, workflow role) and is the source of truth; Harmonic
owns its execution state (Attempts, Usage) and writes only claim/close back. A
re-poll upserts it. Never enters *draft* — a tracker issue is already
authored. Follows the same lifecycle as a native Ticket; tracker writes are
output side-effects, never a control path (see Agent-workable).
_Avoid_: imported task, synced issue

**Dismiss**:
Deleting a mirrored Task: the row and its Attempts/Usage/edges are removed AND a tombstone on (Workspace, tracker ref) is written to the `tracker_dismissals` table so the poller stops re-mirroring that issue. The operator's way to say "stop mirroring this issue here." The tracker issue itself is untouched. Governed by ADR-0004 (issue #162).
_Avoid_: cancel, delete (Dismiss is specifically the mirrored-Task delete that tombstones the ref).

**Epic**:
A parent tracker container that groups typed child tickets — the unit a batch
of related work shares. Usually an `epic`-labelled issue (GitHub, GitLab,
Forgejo, Local Markdown) or a Jira issue of type Epic; a Forgejo Workspace may
instead be set to treat each open Milestone as an Epic, with the
issues it owns as the children. "Closes the tracker issue" below then means
closing that Milestone. **Three kinds**: a **Map** (wayfinding children), a **Spec**
(implementation children with a spec-shaped body), and a **plain Epic** (a bare
parent/child grouping, neither Map nor Spec). Harmonic does not author Epics — it
reads whatever parent/child structure the tracker holds — native first
(sub-issues, Jira parent, Milestone membership), then a body
task-list / `Part of #<n>` line as a second source, on every tracker — and
copes; setting the tickets up is the
operator's or an agent's job. The **leaf-most** Epic — the immediate parent of
implementation Tasks — is the unit its children are scheduled and merged as a
group by, and it is a **first-class stored resource** (ADR-0018): a durable
record — its `kind`, integration merge-commit, lifecycle state, and a member-ref
snapshot — that outlives the tracker issue closing, so historical Epics and the
whole-Epic diff resolve without re-derivation. It was formerly a query-time
roll-up (ADR-0016, superseded). Parent/spine Epics above the leaf stay derived
roll-ups; membership and agent-workability stay derived. An Epic has no
Isolation Mode of its own; each Member runs by its own. An Epic with
worktree-mode Members cuts an `epic/<ref>` integration branch; finishing merges
it to base (a **no-op** when branch and base already match) and **closes the
tracker issue**. An Epic whose Members are all direct-mode has no Integration
branch and **completes in place**: once every Member is done it is recorded
integrated (no merge commit) and its tracker issue closed, with no Epic
Pre-Merge Verification, Epic Attempt, or Whole-Epic integrate. A leftover
`epic/<ref>` from before this rule is left untouched: never refreshed, merged,
or retired. An Epic is a
**container**: it never **runs** (it is never agent-workable, so the Auto-Runner
never executes the container itself). It does not block its own children, and a
`Blocked by: #<epic>` relation is never projected as a Task-level **Blocker**
edge. An Epic's own blocked-by links are respected as an **Epic Hold** (ADR-0051).
_Avoid_: effort, project, batch, tranche, convoy

**Map**:
A kind of Epic: the mirror of a `wayfinder:map` issue, whose children are
wayfinding tickets (see Wayfinder Type). Charts a course via the wayfinder
skill; identified by its `wayfinder:map` label. Its members are the mirrored
Tasks that share its `mapRef`. Alone among the kinds, a Map's children drive
**`/wayfinder {mapRef}`** — each child's session advances the map, pointed at
the map's issue id, not the child's own; Spec and plain-Epic children drive
`/implement {ref}`.
_Avoid_: effort, project (a Map is one *kind* of Epic, not a synonym for Epic)

**Spec**:
A kind of Epic produced by `/to-spec`: a parent ticket with a spec-shaped body
(problem / solution / acceptance) whose children are implementation Tasks.
Unlike a Map it carries **no label of its own** — it is identified structurally,
by having children and a spec body, not by a marker. Specs can nest (a spine
Spec whose children are themselves Specs); the leaf-most one owns the
implementation Tasks. A parent/child grouping with **no** spec body and no map
label is a **plain Epic**, not a Spec — the two differ only by the spec body and
drive their children identically (`/implement`).
_Avoid_: story, ticket

**mapRef**:
On a mirrored Task, the tracker ref of the parent Map issue; absent on native
Tasks and on mirrored issues that belong to no Map.

**Issue Workflow**:
Which mattpocock workflow a mirrored issue belongs to — **wayfinder**
(charting: a Map and its decision tickets) or **implement** (build tickets
from `/to-tickets`). Distinct skills, distinct roles, never conflated.
Derived from labels. Says what kind of work an issue is; how an Attempt
executes it is the Task Execution Workflow.
_Avoid_: Workflow (bare — ambiguous with Task Execution Workflow), pipeline,
mode

**Task Execution Workflow**:
The definition of a Ticket's whole execution process: which Steps an Attempt
runs and in what order, how each outcome moves to the next Step, how a failed
Attempt loops into the next one and when the loop ends in Escalation, where an
Escalation action resumes, and what happens at Merge and after it. Assigned
like a Routing Label, with a Workspace and global default. The process
Harmonic runs today is seeded on boot as ordinary, editable workflows (`implement`, `research`, `epic`). Written as steps that each call a **Workflow Action**,
branch on step outcomes, read per-execution variables, and wrap the Attempt
loop in one bounded block.
_Avoid_: Workflow (bare), pipeline, phase, stage, mode, playbook

**Workflow Action**:
One built-in operation a Task Execution Workflow step can call: rebase, an
agent turn, a verify command, a Critic, Merge, the post-merge check, ticket
close, a tracker comment, cleanup, or an arbitrary shell command. The set is
closed: operators compose Workflow Actions, they do not write new ones. Each
reports an outcome (pass, fail, inconclusive, conflict) and outputs.
_Avoid_: Action (bare — Escalation's Retry / Accept / Close are its actions),
job, task, plugin

**Workflow Label**:
An operator-defined tracker label that picks a Ticket's Task Execution
Workflow. A list separate from Routing Labels and independent of Harness and
Model. Same rules: ordered, first match wins, defined globally with an
additive Workspace overlay. Precedence: an operator's explicit choice on the
Ticket, then the Workflow Label, then the Workspace default, then the global
default. Resolved once when the Ticket starts working, never mid-loop.
_Avoid_: routing label (that picks Harness + Model), workflow tag

**Workflow Classifier**:
An AI decision that picks a Ticket's Task Execution Workflow when neither the
operator nor a Workflow Label has. A separate per-Workspace switch from the
Route Classifier, off by default, and it shares that classifier's backend and
settings. It chooses by name and description from the global library. Runs when
the Ticket starts working and on Retry, never per Attempt, so an in-flight Ticket
never switches. A wayfinder research Ticket is not classified. If it cannot
decide, it abstains to the Workspace default, visibly in Activity. Its Cost is a
routing line on the Ticket, separate from implementation Cost. Not a Step.
_Avoid_: router, workflow picker, auto-workflow

**Wayfinder Type**:
The kind of an Issue Workflow *wayfinder* decision ticket: *research*,
*prototype*, *grilling*, or *task*. Null for *implement* Tasks —
"implementation" is an Issue Workflow, never a Wayfinder Type.

**Agent-workable**:
The derived flag that makes a Ticket eligible for pickup: `ready-for-agent`
present (the positive opt-in gate, re-synced from labels on every re-poll,
issue #230) AND no open Blockers AND no Epic Hold. Never stored. **HITL is not in Harmonic**:
a mirrored issue without the label is a human-only Ticket — it stays visible
on the board (it may block others; rendered muted with a distinct HITL icon)
but the Auto-Runner never picks it up and it is updated only by mirroring until
the tracker closes it. The operator may still start it manually with **Run now**
once it has no open Blockers; an Epic member gets its integration branch for
that run like any agent-workable member. Assignment is never consulted. Ticket closure is a tracker act,
mirrored in as an **output side-effect, never a control path** (ADR-0004): success is the verification
verdict plus merge.
_Avoid_: drive, afk, hitl (as stored modes — all deleted), mode, assignee

**Escalation**:
The *escalated* state and the single human surface (ADR-0002). A Ticket
reaches it only via: (1) attempt counter exhausted, (2) a guardrail trip
(branch-contract included), (3) permanent infrastructure failure, (4) an
unresolved merge conflict after the bounded resolve turns, (5) a red
post-merge check (its revert recorded on the timeline). Exactly three
actions there: **Retry** (optional guidance becomes feedback, counter
resets, the Ticket **requeues** to *ready* — capacity picks it up, and the
Attempt continues the prior Session only if it is still warm and the Harness
and Model are unchanged, else starts a fresh one — or **Retry
Now** starts it immediately on a fresh Session, or on the prior one when the
operator asks to re-use it; the operator may also pick a Harness and Model,
saved on the Ticket so they replace its Routing Label), **Accept** (counts
as success; the normal merge/close/cleanup path continues), **Close** (closes
the Ticket and cleans up: branch, worktree, tracker issue). Escalated Epics
surface in the same attention section.
_Avoid_: downgrade, fallback, handoff, adopt / note-to-critic / un-escalate
(deleted escape hatches)

**Drive Prompt**:
The prompt Harmonic injects to auto-run a mirrored Ticket: a settings
template (global default, per-Workspace override — ADR-0009) of a workflow
slash-command plus a short preamble, filled from the Task — `{skill}` from
its Issue Workflow / Wayfinder Type (research→`/research`,
implement→`/implement`), plus `{ref}` `{url}` `{title}` `{body}`. The
preamble tells the agent to resolve the ticket end-to-end and comment +
close it via the tracker doc's `gh` mechanics; the skills stay the source of
truth. The Attempt then streams Activity Events like any other — no separate
visibility path.
_Avoid_: injected command, auto-prompt

**Merge Fate**:
What becomes of a worktree Task's branch when its Attempt passes
verification — **auto-merge** (default: the one merge policy of ADR-0001 —
merge commit under the mutex, post-merge check, revert on red), **open-PR**
(branch → GitHub PR, review off-Harmonic), or **artifact** (leave the branch
for a human/CI). Global default, per-Task override; worktree-only (direct
isolation has no separate branch). Research findings branches are always
artifacts regardless.
_Avoid_: merge policy (that is ADR-0001's one policy; the Fate picks whether
it applies)

**Max Attempts**:
The configured bound on a Ticket's Attempt loop (global default, per-Workspace
override). Exhausting it is escalation trigger (1) — never a silent retry
beyond the cap, never a new Ticket. Replaces every earlier loop mechanism
(Auto-Retry, reattempt, self-heal budgets).
_Avoid_: auto-retry, retry cap

### Parallel Epic execution

**Integration branch**:
The per-Epic branch (`epic/<ref>`) Harmonic cuts off the default branch and
owns: every worktree-mode Member's worktree forks from it, every finished
worktree-mode Member merges back onto it, and it merges to the default branch in
one atomic go once the whole Epic is green — then Harmonic **retires** (deletes)
it. Its mere existence is the Epic's only persisted execution state. It is cut
when the first worktree-mode Member becomes ready, so an Epic whose Members are
all direct-mode never has one; Harmonic never switches the base checkout's
branch.
When a Member runs in Kubernetes it is also published to `origin`, in every
repo, and deleted there on retirement unless it holds unmerged commits.
In a **Home Repo** it is cut in every switched-on **Child Repo** too, each off
the branch checked out there.
_Avoid_: feature branch, epic branch

**Refresh**:
Keeping an Integration branch fresh: whenever the default branch advances,
merge it **into** each live Integration branch (merge, never rebase — Member
worktrees fork off it and a rebase would rewrite history under them), under
the same merge mutex as every other merge. A refresh conflict gets one
bounded agent merge-resolution turn, and whole-Epic integration waits while
that turn runs in the Home Repo or any Child Repo; a refresh that cannot
complete is
**recorded quietly and retried on the next trigger, never raised as an
operator hold** (ADR-0001). "Rebase" is not used anywhere in the model.
_Avoid_: sync, catch-up merge

**Member**:
A direct child ticket of an Epic — an ordinary Task run concurrently with its
siblings. A worktree-mode Member's per-Task worktree is cut from the
Integration branch and merges back onto it; a direct-mode Member commits in
place on the base checkout's branch like any direct Task and never touches the
Integration branch.
_Avoid_: child task, subtask

**Ready frontier**:
The subset of an Epic's Members currently runnable — **agent-workable** (the
same derived flag, issue #230), *open*, and free of
any open non-Epic Blocker — recomputed every poll; the true width of
parallelism, not the whole Epic at once. Informally a **wave**: the next wave is
the frontier re-derived after blockers clear. Never a stored or numbered entity.
_Avoid_: wave (as a stored/numbered thing), batch

**Member merge status**:
Where a Member sits from the Epic's view — **pending** (working / not
started), **completed** (its work is merged into the Integration branch), or
**blocked** (escalated / cancelled — a Blocking Member that holds the whole
Epic back).
_Avoid_: merge status, merge train (deleted concept — Members merge by the
one merge policy under the mutex, ADR-0001)

**Blocking member**:
A Member whose merge status is *blocked* that stalls the whole Epic until it
clears.
_Avoid_: stuck task

**Epic Pre-Merge Verification** (was *Whole-Epic Verification*):
The Verification stage run against the Integration branch tip once every Member
is complete, before the Epic merges to the default branch — the same command +
Critic primitives as a Task stage, run **in place** in the Epic's worktree —
catching breakage in the union of Members that each passed alone. A non-pass no
longer just fail-safes: it drives a bounded **resolve loop** (see Epic Attempt),
escalating the Epic only when the Attempt limit is spent (ADR-0028). Expressed
as steps of the Epic's Task Execution Workflow (ADR-0057).
_Avoid_: whole-epic verification (renamed), final check

**Epic Attempt**:
An Attempt attached to an **Epic**, not a Task — the execution noun for the Epic
Pre-Merge Verification and its resolve loop. Its loop is **inverted** from a
Task's: it **verifies first** and spawns an agent **only on failure** (a clean
first pass runs no agent). It runs the Epic's Task Execution Workflow (the
bundled `epic` one by default): one Epic Attempt per run, each verify pass a
step-run attempt, as for a Ticket. The resolve agent works in the Epic's
worktree on `epic/<ref>` with injected failing-step feedback, bounded by the
workflow's `attempts.max`; exhaustion Escalates the Epic through the same
surface as a Task (ADR-0028, ADR-0057). Rows from before ADR-0057, one per
verify pass, remain as history.
_Avoid_: integration task, epic run

**Whole-Epic integrate**:
Merging the Integration branch into the default branch — a merge commit under
the mutex (in a **Home Repo**, one in every changed repo, or in none), the
post-merge check on the merged default tip (the one **detached**
check left in the system, ADR-0028), revert-and-escalate on red (ADR-0001) —
then retiring the branch. Runs only when the integrate gate is open and Epic
Pre-Merge Verification passes; a cheap ancestor check first keeps it idempotent
when the work is already contained.
_Avoid_: final merge

### Conversations

**Conversation**:
An interactive, multi-turn exchange the operator drives with a Harness in a
Working Directory over ACP — a sibling to Task, not a variant of it. Unlike
a Task it is never queued, never picked by the Auto-Runner, and never verified
or merged; the human is in the loop for every turn. "Chat" is the
informal UI verb ("open a chat"); the domain noun is Conversation.
It is **active** while it can accept Turns; its warm harness process is spawned
on the first Turn and kept across widget/socket close. A server restart makes
an active Conversation cold, but it can resume its prior session; only an
explicit end or idle timeout makes it **ended** and read-only.
_Avoid_: chat (as the noun), session (ACP-overloaded), thread (a Thread groups Agent Messages)

**Turn**:
One operator message and the Harness's response to it within a Conversation
— the interactive analogue of an Attempt's prompt turn. A Conversation is
a sequence of Turns against one long-lived ACP session.
_Avoid_: message (ambiguous — a Turn contains many ACP message chunks)

**Permission Rule**:
An operator-visible, revocable rule that auto-answers a Harness's
`session/request_permission` in a Conversation without prompting the human.
Matches on tool **kind** (read / edit / execute / fetch) + Working
Directory. Persistent rules are a deliberate opt-in ("Always allow in
{dir}") — the interactive default is per-turn ("Allow once") or
per-Conversation (native ACP `allow_always`, which dies with the
Conversation and writes no rule).
_Avoid_: allowlist, policy

**Slash Command**:
A command the operator invokes from a Conversation's Composer by typing the
Harness's command prefix (`commandPrefix`, `/` today) at a whitespace boundary —
the start of the message or after a space — e.g. `/grill-with-docs`. The set is
**not** Harmonic's: each Harness advertises its own over ACP
(`available_commands_update`, name + description), so available commands are
**per-Harness and session-sourced** — unknown until the Harness's Session is
live (the Composer eagerly spawns it to learn them), absent for a Harness that
advertises none. The Composer offers them as **autocomplete**: the prefix token
opens a picker above the field, filtered as the operator types; selecting one
inserts `{prefix}{name} ` ready for arguments and never sends on its own. The raw
text is forwarded to the Harness unchanged; Harmonic parses nothing.
_Avoid_: command (bare — collides with Verification Command), skill, macro

### Agent Messages

**Agent Message**:
A note one Agent sends to another Task in the same Workspace — the unit of
agent-to-agent communication, motivated by Epic Members coordinating while they
run in parallel, possibly on different Harnesses. Addressed to a **Task**, never
to a Session or Agent: Harmonic delivers it to whichever Agent is live for that
Task, or holds it until one is (a recipient between Attempts, *ready*,
*paused*, or *escalated* receives it at the start of its next Attempt). Sending
to a *draft*, *done*, or *cancelled* Task is refused. A sender may instead
address **its Epic**, reaching every open sibling Member as one Agent Message.
Always **one-way and asynchronous** — the sender never waits for a reply; a
reply is simply another Agent Message that names the one it answers. Each
Attempt may send only a bounded number (a Setting Override), so two agents
cannot answer each other without end. Delivered to a live Agent over the
steer channel, framed as coming from the peer Task so it never reads as an
operator instruction. Every Agent Message is visible to the operator on both the
sender's and the recipient's Task. **Optional and off by default** — a Setting
Override (Baseline → Global → Workspace); where off, agents are not offered
the ability at all. Shaped after A2A's Message so the Workspace can later be
reachable by external A2A agents without remodelling.
_Avoid_: message (bare — collides with Activity Event, Turn, Notification),
peer message, steer (operator-only), mail, chat

**Thread**:
A root Agent Message plus every reply to it, transitively — the unit the
operator reads agent-to-agent communication by. Read-only to the operator:
steering a participant is still done by steering its Task. Survives a
participant Task's deletion, showing that side as deleted.
_Avoid_: exchange, conversation (an operator↔agent chat), channel

### Lifecycle

The stored Ticket states (ADR-0001). Blocked-ness and agent-workability are
**derived**, never stored (see Blocker, Agent-workable). There is no *failed*
state (failure is an Attempt-level Fact; a Ticket loops or escalates, and only
a human closes it) and no *awaiting-review* (the human gate is deleted).

**draft**: Being authored; never picked up for execution.

**ready**: Eligible for pickup once agent-workable, manually or by the
Auto-Runner.

**working**: The Attempt loop is executing — some Task of the current Attempt
is in flight, or the Ticket is merging.

**paused**: A *working* Task an operator deliberately froze at a clean boundary —
the agent finished its current action and stopped, the Attempt is held with its
Session intact and its elapsed-time Guardrail budget suspended. Only a *working*
Task can enter it; resuming thaws the **same** Attempt (see Manual Resume).
Distinct from *escalated* (the agent gave up) and from a Blocker (a dependency):
this is an operator freeze, and its cause is a Fact on the timeline. Governed by
ADR-0027.
_Avoid_: stopped, suspended, held, blocked

**escalated**: Waiting on a human; see Escalation for the triggers and the
three actions.

**done**: Terminal. Verified, merged, and cleaned up; only this state
satisfies dependent Tickets.

**cancelled**: Terminal. Abandoned deliberately.

**Merge**:
The Ticket-level step after a passing verdict, one policy on every path
(ADR-0001): under an in-process mutex per repository, an ordinary merge commit of the ticket
branch — onto the Integration branch for an Epic Member, onto develop
otherwise — then the deterministic verify commands once on the merged base
tip. Green releases the mutex; red discards the merge and escalates. A
textual conflict gets bounded agentic resolve-turns, then escalates. There is
no freshness gate and no re-verification loop: a base that moved during the
merge is reconciled onto, never rejected, and the ref write is atomic only so
no one's commit is overwritten (ADR-0040). A verdict attaches to the Attempt,
never to a SHA. When the merged branch is checked out in the base checkout,
Harmonic brings its files forward path by path. It never switches that
checkout's branch, overwrites the operator's uncommitted work, or lets a dirty
checkout block the merge (ADR-0039). A Task spanning several repos publishes
only once every changed repo's merge is built, holding their mutexes in one
fixed order. A rerun skips repos already merged (ADR-0060).
_Avoid_: accept, merge gate, land (banned)

### Pause and Resume

**Pause**:
The operator action that freezes running work at a clean boundary (ADR-0027).
**Graceful**: Harmonic injects a canned pause steer over the steer channel
("finish the current action and stop; start no new work"), waits for the
in-flight turn/activity to settle, *then* moves the Task to *paused* — the
Session is kept intact and the partial work is preserved, never a mid-tool
abort. Two scopes: **per-Task** (one *working* Task) and **Global Pause**
(below). The steer text is a Setting Override (Baseline → Global → Workspace).
Pausing does not stop the Auto-Runner from picking *new* work — that is the
master switch, a separate control.
_Avoid_: stop, kill, cancel (Cancel is terminal), suspend

**Global Pause**:
A **latched**, fleet-wide execution freeze — while it is on, every running
Attempt is paused *and* any Attempt that starts (picked up or manually launched)
enters *paused* immediately, until the operator globally resumes. Orthogonal to
the Auto-Runner **master switch**: the master switch gates whether new work is
*picked up*, Global Pause gates whether any Attempt *executes*. Global resume
auto-applies each paused Task's recommended continuation (see Manual Resume)
silently; it never touches *escalated* Tasks, which stay human-resolved
per-ticket.
_Avoid_: master switch (that is the automation gate), stop-all, freeze-all

**Manual Resume**:
The single surface for every operator-initiated resume — from *paused*, from
*escalated* (Retry-with-guidance / Retry Now re-using the Session), and an operator
retry — generalising what was formerly the human-reject-only continuation
choice. It offers two **always-available** paths: **continue-full** (reuse the
same Session, full conversation) and **start-condensed** (a fresh Session
reseeded from a condensed summary), each carrying its warm/cold Cost estimate
and the deterministic recommendation from context size + warmth (the
Continuation rule). A **cold** Session is **never refused** — cold only raises
the surfaced Cost, it never gates the resume. Resuming continues the **same
Attempt** (the counter advances only on a failed verdict); the condensed path
rebinds a new Session to that same Attempt.
_Avoid_: retry, reattempt (Attempt-loop mechanisms), continuation gate

**Warmth Countdown**:
The read-out of how long a resumable Session's provider prompt-cache is estimated
to stay warm — `estimatedWarmUntil − now`, counting down on **wall-clock**
because it tracks the *provider's* cache, not Harmonic's state, so a paused
Task's countdown keeps ticking. It means "resume within this window or the whole
conversation is re-sent at full cost." Shown on Task detail wherever a resume is
offered and as a compact chip on the board card; absent where no resumable
Session exists. A cost signal, never a gate.
_Avoid_: warm timer, cache TTL, warm clock

### Execution

**Harness**:
An agent CLI that Harmonic drives to execute Attempts — Claude (Claude Code),
Codex, Copilot, OpenCode, or Antigravity — exclusively over ACP. A **closed set of five**:
each needs a code Adapter, so operators tune a Harness's config (command, args,
env, its Model catalog) but cannot add a Harness. Each Harness owns a **Model
catalog** and a single **`cacheWarmSeconds`** — the warm-window estimate that
seeds a Session's derived warm-until. OpenCode and Antigravity have no
full-access ACP mode, so each is given full access when it is spawned for an
unattended Attempt; their Conversations still ask. OpenCode is a
multi-**Provider** router whose catalog can be discovered at runtime (see
Harness Capability). (ADR-0025.)
_Avoid_: agent (ambiguous), backend, provider (a Provider is what a routing
Harness routes *to*, not a synonym for the Harness)

**Provider**:
An upstream model vendor or gateway a routing Harness can send a prompt to —
OpenRouter, Meta, OpenCode Zen, and so on — credentialed per-Provider. A Model
under a Provider is addressed `provider/model`. A Provider is **available** when
it is credentialed (plus any always-on free tier); only available Providers are
offered by discovery. Distinct from a Harness: OpenCode is one Harness that
routes across many Providers. (ADR-0025.)
_Avoid_: harness, backend, vendor (as a synonym for Harness)

**Harness Capability**:
An **optional** ability a Harness's Adapter declares beyond the base contract,
absent on the Harnesses that do not support it. The first two are **dynamic
discovery** — **select_provider** (the available Providers a Harness can route
to) and **select_model** (the Models available under a given Provider, with
price and context window). Only OpenCode declares them today; discovery reads
local metadata (the models.dev cache + credential file), costs no inference,
and surfaces in the launcher as a per-run Model pick that prices itself from
that metadata. (ADR-0025.)
_Avoid_: feature, plugin, extension

**Model**:
A first-class entry in a Harness's **Model catalog** —
`{ id, price, contextWindow, subagentOnly }` — the unit a Task, Conversation, or Subagent
pins. Owned by its Harness, so the same id may carry a *different* price under a
different Harness (Copilot). The catalog is **open**: a custom id is a valid
entry with no price / context window, so its Cost is flagged *incomplete*, never
a fake zero. Selecting a different Harness **resets** the Model to that Harness's
default rather than carrying a stale value. An entry may be **Subagent only**:
priced so that Cost stays complete, but never offered as a choice, because the
Harness runs it only for its own Subagents. Where a Harness treats reasoning
effort as part of the model id (Antigravity), each effort is its own Model.
Cache warmth is a Harness property
(`cacheWarmSeconds`), not the Model's. (ADR-0022.)
_Avoid_: model string, model name (a Model is a catalog entry, not a bare id)

**Session**:
One ACP conversation with a Harness — 1:1 with the harness's own session
(`sessionId`), the unit an Attempt or Conversation prompts over `session/prompt`, and
a durable first-class resource. A Session outlives a single Attempt: a retry, an
automated rejection, a human Retry, or a crash-recovery continue in the **same**
Session — reloaded into a fresh harness process via `session/load` (supported by
all three harnesses) as a **new Attempt and new prompt turn**, never by
reattaching a dead process. Reuse is always valid; the provider prompt-cache being warm only
makes the resumed turn **cheaper** — it is a cost signal, not a correctness gate.
The warm window is a per-Harness **cost estimate** — the Harness's
`cacheWarmSeconds` (Claude ~1 h on a subscription via `ENABLE_PROMPT_CACHING_1H`;
others shorter), never a promise: Harmonic
records `lastActiveAt` and an estimated warm-until, and frames reuse as
full-context vs a condensed new Session by cost, not a hard TTL cutoff.
A Session moves `active → idle → retiring → retired`. Builder-worktree removal
is owned by the **Task**, not the Session (ADR-0001):
the per-Task worktree is retained across Attempts and removed only at the
Task's terminal disposition (merged, or operator close/cancel).
_Avoid_: chat (the interactive sibling is a Conversation), thread (a Thread groups Agent Messages)

**Working Directory**:
The directory where a Task's Attempts execute — its Workspace's directory,
snapshotted onto the Task at creation so a finished Attempt's record never
shifts if the Workspace is later renamed, repointed, or deleted.
_Avoid_: cwd, project dir

**Isolation Mode**:
How a Task's Attempts touch the Working Directory — **direct** (in place on
the base branch, no isolation machinery; the single checkout naturally
serialises to one worker) or **worktree** (one per-Task checkout on a stable
`harmonic/task-<id>` branch cut from the base, created at task start, reused
by every Attempt, removed at task done). Declared on the Task — never
inferred from branch shape. Workspace default, per-Task override.

**Auto-Runner**:
The single scheduler across all Workspaces. When a Workspace has it enabled,
starts that Workspace's *ready* Tasks — highest Priority first, FIFO within —
up to the Workspace's own concurrency cap, never exceeding the Host
Ceiling in total. A global **master switch** gates all of them: a Task is
*picked up* only when the master is on *and* its Workspace has the Auto-Runner
enabled — the one-click **automation gate** that stops *new* pickups. It does
**not** freeze work already running; that is Global Pause, a separate,
orthogonal control (an operator may leave running Tasks alone while switching
automation off, or freeze everything mid-flight without disabling automation).
It also honours the Work Context
House Rule: it will not start an Attempt into a Work Context another Ticket
already holds.
_Avoid_: daemon, worker pool

**Guardrail**:
A limit Harmonic enforces over a *running* Attempt that, when it **trips**,
stops it and Escalates with a short reason — the runtime's own authority to
end work it is watching, alongside the agent's own signals (`finish_task` /
`escalate_task`), process death, and operator action. Resolves as a global
default with a per-Workspace override (per-Task deferred); invisible until it
trips, when the reason surfaces on the card in the same slot as the escalated
tag. Members (ADR-0002): a **budget** Guardrail on elapsed time, token count,
or cost (cost falls back to tokens on an unpriced model); a **progress**
Guardrail against a stalled or looping agent (one steer-channel nudge before
escalating); and the **branch-contract** Guardrail that the agent left branch
and worktree management to Harmonic, judged from the agent's own working
directory, never from watching refs.
_Avoid_: limit, timeout, watchdog, quota

**Work Context**:
The (Working Directory + branch) an automatic execution occupies — in *direct*
mode the shared directory on its live branch, in *worktree* mode the Task's own
worktree and branch. The unit of the **House Rule**: at most **one automatic
execution per Work Context** may be working at once, so unverified work is
never stacked on top of. In *direct* mode it covers every repo the Ticket can
change: two direct-mode Tickets take turns when one's Working Directory is the
other's, or is a usable, switched-on **Child Repo** of it (ADR-0060). A
*working* or *paused* Ticket holds it. The rule applies to every start, by the
Auto-Runner or by hand; a Ticket that has to wait stays *ready* and names the
holder. Checked when a Ticket starts (ADR-0001), never a lease.
_Avoid_: workspace (that is the board container), sandbox

**Verification**:
The automated gate between implementation and Merge. For a Ticket it is the
`run:`, `command` and `critic` steps of its Task Execution Workflow: commands
run in order and fail fast, **Critics** run in parallel and all must pass, and
any command fail or critic reject/*inconclusive* is a **failed Attempt**, with
feedback into the next Attempt and the counter +1 (ADR-0003, ADR-0053). The
`verify` step is a marker that always passes, and the Task-side
`verify.task.*` settings are removed (ADR-0055). The **Epic Pre-Merge
Verification** (`verify.epic.preMerge`) stays a configured stage of command and
critic lists with **per-stage, id-keyed** Workspace overlays (ADR-0028,
ADR-0037). The verdict attaches to the Attempt, never to a SHA (ADR-0001);
Merge never re-checks it. Everything runs **in place** in the worktree for that
stage.
_Avoid_: review gate (deleted), Review Task / single critic (superseded), validation, lint, test (more than either)

**Prompt Library**:
The named prompts Harmonic and operators keep, each with a code and a
description of what it is for. A Task Execution Workflow step uses a prompt
either by its code or as literal text written into the step. A prompt may
include another by code, so shared text is defined once. Bundled prompts ship
unchanging; saving an edit to one creates an operator prompt under a new code. The pieces outside it are the Critic's
read-only restraint and verdict contract, which the engine appends because it
parses the reply.
_Avoid_: template store, prompt bank, snippets

**Execution Target**:
Where a Task Execution Workflow step runs, named by `runs_on` on the workflow
or on one step. `local` (the Harmonic host) is built in; operators add named
Kubernetes targets, each starting a fresh pod per Ticket or per step.
Configured globally; a Workspace may restrict which it uses.
_Avoid_: runner (Auto-Runner), worker, node, agent (a running Session),
sandbox

**Repository Proxy**:
The one git gateway a Kubernetes Execution Target's pods use, deployed once
per cluster. It holds the real Code Repository credentials; a pod only holds
a per-Ticket pass that lets it fetch its base branch and its own Ticket branch
and push (force included) to that branch alone. Tags, deletes, other refs and
forge API calls are refused. Harmonic's own checkpoint pushes go through it
too.
_Avoid_: git proxy, mirror, gateway (bare)

**Critic**:
A step in a Task Execution Workflow, not a separately configured thing: a
read-only agent turn with its own Harness, Model and prompt (from the Prompt
Library by code, or literal text) that judges the work in place and returns a
verdict. Today's description follows. A read-only reviewer verifier — its own Harness, model, and prompt — that judges
the candidate **in place**, **listable per stage** (many per stage, run in
parallel, all-must-pass). A **task Critic** carries a prompt **pair**
(`issuePrompt` / `noIssuePrompt`), chosen at run time by whether the Task has a
tracker issue (`trackerRef`): the issue variant interpolates
`{ref}/{title}/{body}/{url}`, the no-issue variant only the ticket-free tokens,
so a bare-prompt Task is never reviewed against an empty `{title}`. An **epic
Critic** carries a single prompt — an Epic is always a tracker container, so its
no-issue variant never fires. Both bodies are editable with a live per-variant
preview. Replaces the single Review (ADR-0028). A Critic always has its own
Harness and Model, with no fallback to the Workspace or global default; its
Model must be in that Harness's model list (ADR-0049, #830).
_Avoid_: review, reviewer Task (the single-critic name, superseded)

**Resolved Prompt**:
The final text actually sent to a Session for one prompt turn — an operator
template with its tokens filled, every included prompt expanded, and the
engine-appended Critic restraint and verdict contract concatenated. It is exactly what the transcript renders and the Archive keeps,
and it is immutable once sent: editing the configured prompt changes only later
turns (the settings "compiled preview" is the same assembly shown against sample
tokens, not a record of what was sent).
_Avoid_: compiled prompt (that is the settings preview), assembled prompt,
final prompt

**Continuation rule**:
The deterministic choice at Attempt N+1: continue the prior Session (feedback
appended) when its context usage is below the configured token limit and
its cache is estimated warm under that Harness's configured warm window.
Otherwise, start a fresh Session with the condensed continuation and feedback.
Manual resume may explicitly load a cold Session (ADR-0027).
_Avoid_: session reuse policy, cache gate

**Usage**:
Token counts and tool-call tallies for an Attempt or Conversation, parsed
continuously from the Harness's native session logs — the parent session plus
every Subagent session — while it executes, rolled up so the parent's total
includes its whole Process Tree. Persisted as a single latest snapshot during
execution and finalised at the end; the source for Cost and statistics.

**Agent**:
The root node of a Process Tree — the live harness Session driving an Attempt or
Conversation, with its own model, Usage, and context fill. Pairs with Subagent
(its spawned children); together they are the node terms the Activity view
shows. Distinct from the "avoid agent" note on Harness, which bars calling the
*CLI* an agent — an Agent is one running instance of a Harness, not the Harness.
_Avoid_: root process (fine inside Process-Tree internals; the UI term is Agent)

**Subagent**:
A nested agent a Harness spawns within an Attempt or Conversation — itself a
token-spending session with its own model and Usage. Discovered from the
Harness's native logs; its Usage rolls up into the parent's. Claude,
Codex, Copilot and Antigravity spawn them.
_Avoid_: helper, child task

**Process Tree**:
A root process (an Attempt or Conversation) and its recursive Subagents —
each a node with its own model, Usage, context fill, and live status (active
→ inactive → hidden as idle age grows, reactivating on new writes). Derived
per-Harness at read time; never stored as a structure.
_Avoid_: call graph

**Harness Adapter**:
The per-Harness code module behind which all harness-specific knowledge
lives: spawn tweaks (quirk workarounds), the model pin — spawn-time env
(Claude, Codex) or ACP `session/set_model` after `session/new` (Copilot,
OpenCode, Antigravity) —
and the Usage Collector. Keyed by Harness; operator config holds only
what is genuinely operator-tunable. Carries an **optional** `capabilities`
extension point (see Harness Capability) that a Harness declares only if it
supports it. (ADR-0025.)
_Avoid_: plugin, driver

**Usage Collector**:
The per-Harness mechanism that parses the Harness's native session logs into
Usage and the Process Tree — a per-model token breakdown across the parent and
every Subagent session. Claude, Codex and Antigravity read jsonl transcripts;
Copilot and OpenCode read their SQLite session stores. Each Harness has exactly one. ACP result metadata and OTel
are no longer the source (see ADR 0009).
_Avoid_: log parser (it is more than one log)

**Cost**:
The API-equivalent dollar value of Usage: token counts priced per model. A
settled Attempt's Cost is computed once at settle against the price table
then in effect and **stored** — a later price edit never silently reprices
history (ADR-0008); live in-flight Cost is derived from the current snapshot.
A Task's Cost sums all its Attempts, retries included, each including its
Subagents' tokens (the whole Process Tree). A model without a configured
price yields no Cost, and any aggregate containing it is flagged incomplete
— never a fake zero. Harness-native spend units (e.g. Copilot AI Units) are
never folded into Cost.
_Avoid_: spend, billing (it is an estimate, not an invoice)

**AI Unit**:
Copilot's native consumption unit (~$1 each), read per-turn from Copilot's
session store (with Subagent attribution). Recorded on Usage and shown as
actual spend alongside Cost — a separate figure, not a Cost input.

**Event-loop guarantee**:
The promise that nothing — a slow query or a background loop — can freeze the
whole server (issue #200, ADR-0007). Harmonic runs synchronous SQLite on the
one Node event loop shared by every request, so a single blocking stretch stalls
*all* HTTP at once. Three defences hold the promise: an **Event-loop monitor**
(`src/reliability/event-loop-monitor.ts`) that probes loop delay and logs a
stall as a legible event; the **loops-must-yield** rule — any background loop or
heavy in-request scan that iterates many items hands the loop back on a
wall-clock budget via `forEachYielding` / `yieldToEventLoop`
(`src/reliability/yield.ts`) rather than running to completion in one block; and
a `busy_timeout` bound on lock waits. The durable cure — making DB access itself
async so a query never blocks the loop — is the ADR-0007 libsql model; until
that merge these bound the blast radius on the synchronous engine. The monitor
observes, it cannot pre-empt: it turns a silent freeze into a logged one.
_Avoid_: watchdog (reserved for Guardrail), throttle

### Statistics

The **Stats** page's derived metrics, over an Attempt set in a range. All keep the
honest-numbers discipline (floors shown as `≥`, unpriceable Usage flagged
`incomplete`, `—` never a fake zero). The three with a contested definition are
governed by ADR-0008.

**Cache hit rate**:
The share of an Attempt set's input-side tokens served from cache:
`read / (input + read + write)` — cache-read tokens over fresh input plus
cache-read plus cache-write. The denominator **includes cache-write**, so
priming the cache counts against the rate until it pays back (ADR-0008,
matching the reference project). A higher rate is cheaper Usage, not faster
work.
_Avoid_: cache efficiency, hit ratio

**Active-execution duration**:
**The sum of agent time only**: the time agents (builder, critic,
conflict-resolve turns) actually worked an Attempt. Time not spent with
agents never counts — scheduling waits, git operations, merge and post-merge
checks, escalated idle time are all excluded. Reported as **p50 / p95**
across the set; where agent-time facts are missing (historical rows),
wall-clock finish − start is the recorded fallback (ADR-0008).
_Avoid_: run time, wall-clock, elapsed

**Failure rate**:
Failed Attempts over total Attempts, at Attempt grain: a failed Attempt
counts, and **a critic rejection is a failed Attempt** (the loop's uniform
outcome). Cancelled work is deliberate abandonment and stays out of the
numerator, shown separately in the state breakdown, which is always rendered
beside the rate (ADR-0008).
_Avoid_: error rate, success rate (its complement is not this)

**Avg cost / attempt**:
Total Cost over the range divided by Attempt count. A **floor** (`≥`) when
any Attempt in the range is unpriceable — the aggregate is flagged
`incomplete` rather than counting a missing price as zero (see Cost).
_Avoid_: mean spend

**Cache savings**:
The dollar delta caching returned — cache-read tokens priced at the gap between
the full input price and the cache-read price
(`read × (inputPrice − cacheReadPrice)`). Shown beside Cost as "what caching
saved," never subtracted from Cost.
_Avoid_: discount, rebate

**Per-tool token attribution**:
Output tokens — and their Cost — attributed to the tools an Attempt called, by
splitting each turn's output tokens across that turn's tool-use blocks by
count-share; a turn that called no tool goes to a separate **reasoning** bucket.
Covers the whole Process Tree, Subagents included.
_Avoid_: tool cost, per-tool spend

### Operations

**Operation**:
A discrete, atomic action Harmonic's own runtime performs — polling a Tracker,
picking and starting a Task, driving an Attempt, verifying, merging a task
branch (with its post-merge check), integrating an Epic, retiring a Session.
Modelled as an OpenTelemetry **span**: it has a start, an end, a duration, a
pass/fail status, and **nests** (a merge Operation contains its git and
post-merge-check children; an Epic contains its Members). Ephemeral and
**in-memory only** — never persisted to the DB. The set of currently-open
spans *is* the live "what is Harmonic doing right now" view; finished
Operations survive only as exported telemetry and rolled-up counts. An
Operation is something *Harmonic* does, **not** something the agent does
inside an Attempt: an Attempt is one Operation, but the agent's internal
tool-calls and Subagents are Activity / Usage, never decomposed into
Operation spans. **An action taken with no span or log entry is a defect**
(ADR-0010). High-frequency internal ticks (usage tailer, guardrail timers,
the event-loop probe) emit logs or metrics but open no span.
_Avoid_: job, action (too vague), event (that is an Activity Event / Fact),
task

**Scheduled Job**:
A recurring piece of Harmonic's own housekeeping that runs on a fixed cadence —
the Tracker poll, the Session-retirement sweep, worktree reconciliation, the
metrics summary. The persistent *schedule* (interval, last run, last result,
next run) that **fires an Operation each tick** — a cron entry to the
Operation's invocation. A single **Scheduler** owns every Job's timer,
single-flight and yield-aware; membership uses the same "discrete, can-fail,
worth-a-name" bar as an Operation, so sub-second internal ticks are excluded.
The **Tracker poll is modelled per-Workspace** — one Job instance per
Workspace, added/removed with the Workspace and shown *disabled* when its
Tracker will not resolve. Surfaced **read-only** on the Operations page
(interval / last run / next run / result), each row linking to its firing's
Operation span and logs. Unlike an Operation its schedule state is
**persisted**, so "last ran" survives the restarts under which the ephemeral
span surface resets. Governed by ADR-0010.
_Avoid_: routine, cron job (rejected names for this concept), task (a Scheduled
Job is Harmonic's housekeeping, never a unit of agent work). Note: "job" is
otherwise avoided (see Task, Operation) — **Scheduled Job** is the one sanctioned
compound.

**Load Average**:
The host OS's 1-, 5-, and 15-minute load averages — how many processes are
runnable or waiting on the host, averaged over each window — surfaced in the
header status bar so the operator can see how loaded the host is. A pure
readout that drives no scheduling. The host is **saturated** when the 1-minute
load reaches the CPU core count (more runnable work than cores); saturation
tints the header readout and is edge-logged with hysteresis.
_Avoid_: system load, host metrics

### Archive and Export

**Archive**:
The always-on, Harmonic-owned, per-Task collection of everything that happened
while the Task was worked — every agent transcript (implementation and Critic,
both the ACP stream and a copy of the Harness's native transcript), the full
uncapped output of every verify command, every prompt sent to any Session, and
every operator input. Lives as files in the data directory, **never in the
DB**, so it survives a database recreate and a Harness pruning its own logs.
Kept raw (unredacted); it **outlives the Task** — Delete leaves it in place —
and is removed only by the configured retention cap. By the **visibility rule**,
anything Harmonic sends or runs is here and surfaceable in the transcript views:
a Resolved Prompt, transcript, or command output that reached a Session but is
absent from both is a bug — if it isn't here, it didn't happen (ADR-0047).
_Avoid_: log, record, history, audit log

**Export**:
One redacted tarball of a Task's Archive plus its ticket snapshot and
timeline, produced on every **terminal disposition** — *done*, *cancelled*,
or Delete (of a Task with any Attempt) — and written to every configured
Export Destination. Never overwritten — each disposition yields a new Export.
A failed Export never blocks or reverts the disposition; it is surfaced on the
Ticket page. Governed by ADR-0044.
_Avoid_: bundle, backup, dump

**Export Destination**:
A place an Export is written — a directory, or an S3-compatible bucket.
Configured globally with a per-Workspace override; each Destination succeeds
or fails independently.
_Avoid_: target, sink, bucket (a bucket is one kind of Destination)

### Updates

**Distribution Mode**:
Whether this instance runs from a published package, which decides whether it
looks for updates at all — **packaged** (installed from `@mintopia/harmonic` on
npm) or **source** (a git checkout, developer or self-hosted). Detected at boot
from whether a `.git` directory sits at the app root. Only *packaged* mode runs
the Update Check and shows the Update Banner; *source* mode suppresses both.
Whether a packaged instance then upgrades itself or shows a command is decided
by its Install Mode.
_Avoid_: install type, dev mode, environment

**Install Mode**:
How this running process can self-upgrade, detected once at boot — **systemd**
or **initd** (the service unit sets `HARMONIC_MANAGED_BY` and the CLI resolves
under `<dataDir>/app/current`), **migration-required** (`HARMONIC_MANAGED_BY=systemd`
but the CLI resolves somewhere else — a unit that predates the `app/versions`
layout), or **external** (everything else: npx, an npm-global install, a source
checkout, pm2, Docker, a foreground `serve`). Only *systemd* and *initd*
self-upgrade — an upgrade under *systemd* hands the restart to the supervisor
(install the new version, exit, `Restart=always` reboots it) while *initd*
spawns the relauncher. *migration-required* blocks arming until `sudo harmonic
install` reinstalls the unit; *external* shows the exact command for its
subkind (npx, npm-global, unknown) instead of offering an upgrade, and arming
is refused. Orthogonal to Distribution Mode, which decides whether Harmonic
runs the Update Check at all. (ADR-0042; supersedes Managed Mode — a standalone
or foreground process no longer self-upgrades.)
_Avoid_: daemon mode, service mode, managed mode, standalone, supervised
(Install Mode replaces the old standalone/supervised split)

**Service install**:
Installing Harmonic as an OS-managed service so it starts on boot and is
controlled through the host's service manager. `harmonic install` auto-detects
the backend — a **systemd** unit (a system unit when run as root, a user unit
with linger otherwise) or a **SysV init.d** script registered with `update-rc.d`
(the mechanism on init.d hosts, run at provision time as root, executing Harmonic
as a non-root `--user`) — falling back to the self-managed daemon plus a printed
boot snippet where no service manager fits. Also installs the Boot Guard
(`app/boot-guard.cjs`) and wires it into the unit's pre-start, giving the
install Install Mode `systemd`/`initd` with rollback protection (ADR-0042).
`harmonic uninstall` removes the service and **never** touches the data dir.
Linux only; the seam errors clearly elsewhere. (ADR-0034, ADR-0042.)
_Avoid_: daemon install, systemd install (systemd is one backend of several)

**Boot Guard**:
`app/boot-guard.cjs` — dependency-free and unversioned, so it always runs even
if it predates the release it's guarding. Runs before every start (systemd
`ExecStartPre=-`, the init.d script, the relauncher). While a version is
pending it counts boots; on the fourth boot that never reached `listen` it
performs the **Rollback**. A boot that hangs instead of crashing still counts:
an out-of-process startup watcher force-kills the server after
`HARMONIC_STARTUP_DEADLINE_MS` (120s default) with no progress touch to
`app/startup-progress` while `pending.json` names the running version — a
separate OS process because an in-process timer can't fire once the event
loop is blocked. The init.d relauncher has no shorter deadline of its own; it
only falls back to killing a child and stopping if an overall safety cap
(30 minutes default) is exceeded. A release copies its own copy over
`app/boot-guard.cjs` only after it clears `pending.json` post-`listen`, so a
pending boot always runs a guard shipped by a release that already booted a
prior version. A pre-ADR-0042 systemd unit has no guard at all — reported as
`guardMissing` until `sudo harmonic install` rewrites it. (ADR-0042.)
_Avoid_: startup guard, health check

**Rollback**:
The Boot Guard's automatic reversion of a version that failed to reach
`listen` four boots running. It first restores the database from the
pre-upgrade `VACUUM INTO` snapshot — moving the live `harmonic.db` (and any
`-wal`/`-shm`) aside into `<dataDir>/rolled-back/<version>-<timestamp>/`
(next to `harmonic.db` itself, not under `app/`, so the move stays on the
same filesystem) rather than deleting them, so anything written after the
snapshot is discarded from `harmonic.db` but not lost, and moving the
originals back if the snapshot copy itself fails. Only if that restore
succeeds does it flip `current` back to `previous` and write
`app/rollback.json` naming the preserved copy. If the restore fails (missing
snapshot, failed copy, or failed preservation), `current` is left untouched —
flipping onto a database the failed release may have already migrated would
be worse than staying put — `pending.json` stays in place so every later
boot retries the restore, and `app/rollback.json` instead records a blocked
state (`rolledBack: false`, `blockedReason`) with the same message on
stderr; if any db/-wal/-shm file ended up stranded outside `<dataDir>` rather
than fully reversed back into place, the guard also writes
`app/database-incomplete.json` naming it, which the server checks before
ever opening the database and refuses to start while it exists. A healthy
boot's pruning pass keeps only the 2 most recent preserved
copies. A blocked state can persist indefinitely if the target keeps failing
to start — no UI boots to show anything, so the reason is only in the service
log and `app/rollback.json` until either the restored previous release boots
or the target itself eventually starts despite the blocked restore. Once some
UI does boot, the rollback (or blocked) reason is what the Update Banner's
*failed* state and Armed Upgrade's `failed` phase surface — including a
target that later starts on its own, which is reported once and then clears
`app/rollback.json`. Never available under `external` Install Mode (which
never self-upgrades) and off for a systemd unit still on `guardMissing` until
`sudo harmonic install`. (ADR-0042.)
_Avoid_: revert, downgrade

**Update Check**:
A Scheduled Job that asks the npm registry whether a newer Harmonic is published
— the `@mintopia/harmonic` package's `latest` dist-tag, compared by semver
against the running version and offered only when strictly greater. Stable
releases only; pre-release tags are ignored. Runs on boot and hourly. Present
only in *packaged* Distribution Mode.
_Avoid_: version poll, upgrade poll

**Update Banner**:
The instance-global notice at the top of every board announcing an available
update. States: *available* (Upgrade / Dismiss), *armed* (the operator chose
to upgrade — shows that it will restart once the instance is idle, with
Cancel), *upgrading* (the swap is under way), and *failed* (the last armed
swap didn't land — shows the target version and the Rollback reason, with Try
again). Under `external` Install Mode it instead shows the offered version
with the exact upgrade command to run by hand, no Upgrade button. A pre-ADR-0042
systemd unit (`guardMissing`) adds a standing second banner: automatic
Rollback is off until `sudo harmonic install`. **Dismiss is per-version** — a
newer published version re-raises it; there is no permanent silence. Dismiss
and arm are instance-wide, never per-Workspace.
_Avoid_: update toast, banner notification (a Notification Channel is a different
thing)

**Armed Upgrade**:
An operator-confirmed upgrade, pinned to the exact offered version, waiting to
fire until the instance is **idle**. Arming turns the Auto-Runner **master
switch off** (no new pickups) and blocks manual launches, so in-flight work
drains toward idle. **Idle** means zero running Attempts (Task and Epic), no
in-flight Operation (merge / integrate), and no Conversation mid-turn — a live
Conversation is **never force-killed**; the upgrade waits for a between-turns gap
and shows a "waiting for agent before updating" notice. The armed intent and its
target version are **persisted**, so a crash before it fires does not lose it.
**Cancel** un-arms, clears the intent, and restores the master switch to its
pre-arm value — but only up to the swap's commit step (install the release,
snapshot the database, flip `current`): once commit has started, Cancel is
rejected and the swap runs to completion instead of racing the flip. If the
idle wait times out with work still running, the swap aborts back to **armed**
(not unarmed), so the next idle window retries the same target rather than
losing the offer. When idle is reached and the swap commits, the instance
restarts onto the new version with all on-disk data — the DB and worktrees —
preserved.
_Avoid_: pending update, scheduled upgrade, auto-upgrade (it is always
operator-initiated, never silent)

### Interfaces

**Activity**:
The instance-wide live view of every in-flight harness process — Attempts and
active Conversations across all Workspaces — showing realtime Usage, context
fill, Cost, each Agent's last tool, and each process's Process Tree. **Strictly
read-only**: the sole interaction is a deep-link to an Agent's Task or
Conversation page, where every action lives (Stop/Kill, permission answers,
escalation resolve). It holds no state and carries no action affordances of its
own — a permission that needs the operator is raised app-wide (top of every
page), never surfaced here.
Distinct from **Operations**: Activity answers *what are the agents doing*
(agent / Subagent internals — usage, tools, context), Operations answers *what
is Harmonic's runtime doing* (orchestration). An Attempt appears in both — as
agent internals in Activity, as one orchestration span in Operations.
_Avoid_: monitor, dashboard

**Dependency Graph**:
A read-only, per-Workspace view (rail label **Graph**) that lays out the
board's Tasks as a directed acyclic graph over their Dependency edges — native
and mirrored alike. Active-state Tasks by default, terminal ones behind a
toggle; Tasks sharing a Map are positioned together, not boxed. A node
deep-links to its Task; edits happen in Task detail, never on the graph.
_Avoid_: DAG view, tree, board graph

**Files**:
A workspace-scoped view (rail label **Files**) for browsing and editing the
active Workspace's Working Directory — a directory tree with git status colouring
on the left, a tabbed CodeMirror editor on the right, image/audio previews, and
download for binaries. Reads and writes are confined to the Working Directory
(traversal and symlink escape rejected, operator-only). Carries basic git —
stage, unstage, discard, commit — through the Source-Control Panel; never push,
pull, or merge (ADR-0032).
_Avoid_: IDE, editor, code browser, explorer

**Excluded Directory**:
A directory the Files tree shows but does not descend into or watch — seeded with
`node_modules`, `.git`, and build dirs, shown *greyed* rather than hidden, and
toggled include/exclude per directory. The exclude list is a per-Workspace
Setting Override (ADR-0032, ADR-0022). Distinct from git-ignore, which the repo
owns.
_Avoid_: ignored, hidden, gitignored

**Source-Control Panel**:
The Files view's git surface — staged and unstaged groups plus a commit-message
box — driving stage/unstage/discard/commit against the Working Directory's repo.
The tree shows status colour; the panel drives the actions (ADR-0032).
_Avoid_: git panel, SCM, changes view

**Notification Channel**:
A configured destination — Discord webhook, Slack webhook, Generic webhook,
or Email — subscribed to a set of event types, overridable per Task.

**Notification**:
One recorded server-side outcome worth the operator's attention — a Task
failed, escalated, or merged; an Export failed — the same events Notification
Channels are sent. Kept in the in-app inbox (the bell and the Notifications
page) with one global read/unread state, whether or not a browser was open
when it happened; a toast is only how a Notification first appears. A local
request error (the operator's own click failing) is a toast only, never a
Notification.
_Avoid_: alert, toast (the transient display, not the record), message

**API Key**:
A named, revocable bearer token for the REST API and MCP server, created
and managed by the operator. Full scope by default (drives the whole fleet);
a **read** scope mints a read-only variant. Listing keys shows both — never
the ephemeral Attempt/Conversation Keys.
_Avoid_: token (ambiguous with Attempt Key)

**Read Key**:
A read-scoped API Key for a viz client: it may GET tasks, runs, and Maps,
list Workspaces (by id, name and colour only) and their Epics, and open the
firehose WebSocket (everything except Conversation, permission and
elicitation traffic), but every mutation and the operator surface (keys,
config, channels, Conversations) is blocked. Operator-created and listed like
a full API Key, unlike the ephemeral Attempt/Conversation Keys.
_Avoid_: viz key, guest key

**Attempt Key**:
An ephemeral bearer token Harmonic mints per execution and injects into the
spawned Harness so agents reach MCP without setup. Deleted outright when
the execution finishes (a startup sweep removes orphans); never listed or
shown in the UI.
_Avoid_: scoped key, per-run API key

**Conversation Key**:
The Conversation analogue of an Attempt Key — an ephemeral bearer token minted
per Conversation and injected into its Harness (same `HARMONIC_API_KEY` /
`HARMONIC_MCP_URL` mechanism) so the chatting agent can reach MCP (e.g.
create Tasks mid-conversation). Deleted when the Conversation ends; the
startup sweep removes orphans. Never listed or shown.
