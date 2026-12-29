---
title: Settings & overrides
description: What you can configure globally, per workspace, and per ticket — and how defaults flow down so you can change a whole board at once.
---

Harmonic settings live at three levels: **global** defaults for the whole
instance, **per-workspace** settings for one repo, and **per-ticket**
settings for a single piece of work. Lower levels inherit from higher ones
unless you set your own value, so you can steer one ticket or a whole board
with the same handful of controls.

## What you set where

**Global** (the settings page, header icon) — things that belong to the
whole instance:

- the harnesses and their models (see [Harnesses](/run/harnesses/)),
- model prices (so cost is accurate),
- prompts, in the Prompt Library (how Harmonic talks to
  agents and how agents talk to each other),
- Routing Labels (see [Routing Labels](#routing-labels)),
- notification channels,
- permission rules,
- security (the operator password),
- the machine-wide limit on how many agents run at once.

**Per workspace** — things about one repo:

- its name and folder,
- whether its tracker is on and how often it polls, which tracker it uses,
  which forge hosts its code, and its [triage labels](#integrations),
- whether the Auto-Runner is on for it,
- whether agents may send each other messages, and how many each may send,
- its [Routing Labels](#routing-labels): reorder or turn off the global ones
  and add its own,
- and its defaults for new tickets (harness, model,
  [isolation](/work/branches-and-worktrees/), priority) and how
  many agents it may run at once.

**Per ticket** — override any of those defaults for a single ticket when
it needs something different.

## Defaults flow down

A workspace or ticket uses the level above it unless you give it its own
value; "reset to default" puts it back to inheriting. That's what makes
bulk changes easy:

- Change a **workspace's** default model, and every ticket that hasn't
  pinned its own model follows, so you can re-point a whole board in one
  edit.
- Pin a model on a **single ticket**, and only that ticket changes.

You can adjust a ticket's settings right up until it starts running, so
you can re-point something that's still waiting in the queue.

## Prompts

The **Prompts** tab holds the **Prompt Library**: every prompt Harmonic sends to
an agent, each with a code and a description of what it is for. Prompts that
ship with Harmonic are **Bundled** and read-only. To change one, duplicate it
and edit your copy.

A prompt can include another by its code, written `${{ prompts.<code> }}`, so
shared text such as **Conflict resolution** is defined once and reused. The
library covers:

- **Workflow prompts**: the prompts that workflow steps send, such as the
  implement prompts, **Continue prompt** and **Commit nudge**. Workflows pick
  them by code, so to change one, duplicate it and point the step at your copy.
- **Pause message**: sent to a running Task when you pause it, asking the agent
  to finish its turn and wait.
- **Epic merge conflict resolver** and **Epic refresh resolver**: the turns
  that resolve a conflict when an Epic is merged, or refreshed from the default
  branch.
- Shared pieces such as **Conflict resolution**, **Self-heal**, **Operator
  message**, **Prior session**, the peer message prompts that shape how Attempts
  see each other's messages, and the Critic prompts such as **Critic role**.
  Tick **Include engine fragments** to list these. In your own version of
  **Conflict resolution**, keep `{repoDir}`: it names the repo being merged.
- **Child Repos** (`childRepos`) and its Critic version (`criticChildRepos`):
  added to every agent and Critic step of a ticket with
  [Child Repos](#child-repos), and to no other. They list each repo's path and
  base branch and tell the agent to commit in every repo it changes. The Critic
  also gets the base and candidate revisions of each changed repo. Keep
  `{repos}` in your version: it is where the list goes.

When you save an edited engine fragment, keep the code the dialog suggests, such
as `childRepos-edited`. Harmonic sends your version while it has that code;
under any other code it is only a prompt you can include elsewhere.

A Critic's own prompt is set on its `critic` step in
[Workflows](/work/workflows/#configure-the-critic).

Only **Pause message**, **Epic merge conflict resolver** and **Epic refresh
resolver** can be overridden per Workspace. Everything else is customised
through the Prompt Library and workflows.

A prompt already sent is not rewritten. Edits apply the next time Harmonic
sends that prompt. To see the prompt an Attempt was sent, read its archive on
the Task page (see [Reviewing and merging](/work/reviewing-and-merging/)).

## How much runs at once

Each workspace has a cap on how many agents it runs at the same time, and
there's a machine-wide ceiling no workspace can exceed, so one busy repo
can't swamp the host. Separately, a **master switch** in the header pauses
or resumes all automatic running across every workspace at once, your
one-click way to grab the wheel.

## Permission rules

While you're chatting with an agent in a
[Conversation](/work/conversations/), it asks before it edits a
file or runs a command. If you'd rather not be asked every time, a
**permission rule** lets an agent skip the prompt for a kind of action
(reading, editing, running, fetching) in a given workspace. Rules are
listed on the settings page and you can remove one whenever you want.
Revoking a rule asks you to confirm first.

## Prices

Harmonic shows a running dollar **cost** on every agent's work, based on a
price per model. It already knows the models the built-in harnesses use.
If you add a model it doesn't have a price for, add that price too;
otherwise its work shows as cost-incomplete rather than a misleading zero.

## Integrations

A Workspace's **Integrations** tab has three sections: **Issue Tracker**,
**Code Repository** and **Triage Labels**. Each is per Workspace; there is
nothing to set globally.

### Issue Tracker

The section starts with an **Enabled** switch (*Mirror tracker issues onto the
board*) and a **Poll interval (seconds)**, which can't go below 5.

Harmonic resolves a Workspace's tracker in this order. The **Resolved** line
at the bottom shows the result, for example *Resolved: Jira via Configured*:

1. **Configured**: the tracker you pick here.
2. **Detected**: the one named in the repo's `docs/agents/issue-tracker.md`.
3. **Code Repository**: the forge hosting the code, when it is also an
   issue tracker.

If no tracker is found, the line reads *No Tracker declared*, *Unsupported
Tracker* or *Tracker misconfigured*. While Enabled is off, it reads *Enable
mirroring to resolve the tracker*.

**Configured Tracker** starts on *Inherit (automatic)*, which uses the repo's
declaration. Otherwise pick GitHub, GitLab, Forgejo, Jira or Local Markdown.
Fields below change with the choice; required ones are marked *(required)*.

- **GitHub** has no fields. It uses the `gh` login already on the host. It needs a recent `gh` CLI (2.45 and older fail with "Unknown JSON field"); distro packages are often too old, so install from the GitHub CLI site.
- **GitLab** has one optional field, **Project**, which defaults to the
  repo's `origin` remote. It uses the `glab` login on the host.
- **Local Markdown** has one field, **Folder**, the folder in the repo that
  holds the Markdown tickets. It defaults to `.scratch`.
- **Forgejo** needs **Base URL** and **Repository (owner/name)**. **Epic
  source** chooses where Epics come from: labelled issues or
  Milestones, with labelled issues as the default. **Token Secret name** is
  the Secret that holds the API token and defaults to `FORGEJO_TOKEN`.
- **Jira** needs **Base URL**, **Auth mode** and **Project key**. Cloud signs
  in with an email and API token, so Cloud also needs **Email**. Data Center
  uses a personal access token. The optional fields are **Extra JQL**,
  **Pickup status**, **Done status** and **Reopen status**. **Token Secret
  name** is the Secret that holds the token and defaults to `JIRA_TOKEN`.

Forgejo and Jira show a **Secret** row for their token. It reads **Set** or
**Not set**. Use **Set** (or **Replace** when one exists) to type the value
and **Save**, or **Clear** to remove it. Secrets are write-only and take effect
immediately without the settings save bar. Each Secret is scoped to its
Workspace.

Secrets are encrypted with an instance-level key held in the data directory
(`secret.key`). Back up the data directory with your database to preserve
these credentials; losing the key file makes stored Secrets unreadable.

**Verify tracker** checks the connection and reports *Verified as* the
account, or the error. Disabled while you have unsaved edits; save first.

### Code Repository

The forge that hosts branches, pull requests and merges. **Detected** shows
what Harmonic found from `origin`, or *None detected from the origin remote*. **Override** starts on
*Automatic*; pick GitHub, GitLab, Forgejo or git to choose. **Verify
repository** reports *Reachable on* the forge or the error; disabled while you
have unsaved edits.

- **GitHub**, **GitLab** and **Forgejo** open PRs and merge them. GitHub and
  GitLab use the `gh` or `glab` login already on the host. Forgejo uses the
  Workspace Secret named by a Forgejo Configured Tracker on the same host,
  otherwise the Secret `FORGEJO_TOKEN`, which this card offers to set when no
  Forgejo tracker is configured.
- **git** is push-only: Harmonic pushes the branch but does not open a PR or merge.
  Use it for a host with no pull-request API.

The Code Repository can differ from the tracker, for example Jira issues with
code on GitHub.

#### Child Repos

When the Workspace's Working Directory holds other git repositories in
folders below it, the section ends with a **Child Repos** list. Each row has
a switch, the folder path and the branch checked out there. Every Child Repo
is on by default; switch one off and save to leave it out. Submodules, linked
worktrees and `node_modules` are not listed. The list is hidden when there are
none.

For setup, and for what a ticket does across several repos, see
[Home Repos](/work/home-repos/).

Each usable row also shows the forge detected from that repo's `origin`, or
"None detected from the origin remote". Use the select below it to pick a
different forge for that repo, or **Detected from origin** to go back. A
Forgejo Child Repo adds the `FORGEJO_TOKEN` field above.

A Child Repo that can't be used shows an **Unusable** chip, a switch that is
off and can't be changed, and the reason:

- **Not gitignored**: the Home Repo doesn't ignore the folder. Add the line
  shown (copy it with the button) to the Working Directory's `.gitignore`;
  Harmonic doesn't edit it for you.
- **Detached HEAD**: the repository has no branch checked out. Check out a
  branch in that folder.
- **Whitespace in the path**: the path contains a space, tab or newline, so
  workflow commands can't list it safely. Rename the folder to use it.

### Triage Labels

The label names your tracker uses for each role Harmonic acts on: **Ready for
agent**, **Ready for human**, **Epic** and **Wayfinder map**. Leave a field
empty to inherit it from the repo's `docs/agents/triage-labels.md`, then the
defaults shown as placeholders.

## Routing Labels

A Routing Label maps a tracker label to a Harness and a Model, so the label
on a mirrored ticket decides which agent works it. For example, `reasoning`
can route to Claude with a stronger model, and `cheap` to a smaller one.
Native Tasks have no tracker labels, so they are never routed.

Set them on the **Execution** tab, under **Routing Labels**, next to the Task
defaults. Each row is a label, a Harness and a Model. Drag a row to reorder
the list. Labels are free text and match case-insensitively. A label can
appear only once in the list. The Harness picker lists the Harnesses you
have configured. Changing a row's Harness resets its Model to that Harness's
default model. A row with an empty Model uses the Harness's default model.

When an issue carries more than one Routing Label, the first one in the list
wins. A ticket's Harness and Model come from the first of these that is set:

1. The Harness or Model you set on the ticket yourself.
2. The Routing Label.
3. The Workspace default.
4. The global default.

The label is all or nothing. If you set either the Harness or the Model on
a ticket, the Routing Label is skipped, and the field you didn't set comes
from the Workspace default, then the global default.

### In a Workspace

Global rows are managed in Global settings. In a Workspace's settings you
can reorder them, turn individual ones off, and add labels that exist only in
that Workspace. You can't edit a global row there. To send a global label
somewhere else in one Workspace, turn the global row off and add a local row
with the same label. A label added globally later reaches Workspaces that have
already customised their list.

### When a route applies

- The route is worked out each time an Attempt starts, so relabelling a ticket
  and retrying runs the next Attempt on the new route. An Attempt already
  running is never moved. A new Harness or Model starts a fresh Session. The
  previous Session is continued only when the Harness and Model are unchanged
  and it is still warm, or when you choose to re-use it with **Retry Now** (see
  [Steering the fleet](/work/steering-the-fleet/#retry-accept-and-close)).
  When an Attempt runs on a different Harness or Model from the one before, the
  ticket's timeline records a *Route changed* event.
- An Epic's own turns (resolving it, Refresh, and merge conflicts) route by
  the Epic's own labels, not by whichever Member happens to be running.
- Critics aren't routed by labels. Each `critic` step names its own Harness and
  Model, with no fallback to the Workspace or global default Harness.

### What you see

A ticket on the Board shows its label as a small tag, marked with an arrow
(↳), next to its Harness and Model. The ticket page says *routed by* followed
by the label, beside the Agent. If you set the Harness or Model on the ticket
yourself, the page says *set on this Ticket* and shows the label struck through
as not applied.

### When the Harness isn't configured

There is no fallback. If a route's Harness isn't configured (for example it
was removed after the label was saved), the ticket is escalated instead of
running on a default, and no Attempt starts. The ticket page names the label
and the Harness and offers two ways out:

- **Set Harness on this Ticket…** saves a Harness for that ticket only, which
  overrides the label. The Model then comes from the Workspace or global
  default. To fix it for every ticket, configure the Harness in Global settings
  under **Integrations** › **Harnesses**, or change the label's route under
  **Execution** › **Routing Labels**.
- **Retry** requeues the ticket and starts a new Attempt once the problem is
  fixed. See [Steering the fleet](/work/steering-the-fleet/#retry-accept-and-close).

## Merge-conflict turns

On the **Running Tickets** tab, under **Bounding an Attempt**, **Merge-conflict
turns** sets how many agent turns resolve a merge conflict before the work is
escalated. It applies to a Ticket workflow's `merge` step and to Epic
integration, and can be overridden per Workspace and per Ticket.

What happens to finished work (merge, open a pull request, or leave the
branch) is set by the workflow's publish step, not by a setting. See
[Reviewing and merging](/work/reviewing-and-merging/). The text of the
conflict prompts is on the [Prompts](#prompts) tab.

## Agent Messages

Agents in the same Workspace can message each other. Off by default. Turn it on
and set caps on the **Execution** tab under **Agent Messages**.

- **Let Attempts message each other**: on/off switch.
- **Send cap**: how many messages one Attempt may send. Default 10, minimum 1.

Set both globally, then override either per Workspace; a Workspace shows the global value until you override it. For what operators
see when messaging is on, see [Agent Messages](/work/agent-messages/).

## Archive & Export

The **Archive & Export** tab controls how long Harmonic keeps each task's
Archive and where finished tasks are exported. For what the Archive holds
and what an Export contains, see [Archive & export](/work/archive-and-export/).

Every field on this tab can be overridden per Workspace. In a Workspace's
settings, each field shows the global value marked *Inherited from global
default*. Turn on its **Override** switch to set a value for that Workspace;
**Reset to default** puts it back.

### Archive retention

Both fields are blank by default, which keeps every Archive forever.

- **Keep for (days)**: delete Archives older than this.
- **Max total size (MB)**: once Archives pass this size, delete the oldest
  until they fit.

The **Archive retention** Scheduled Job applies these limits every hour. It
skips tasks still in progress, tasks that finished in the last hour, and
tasks whose Export has failed or is waiting on a retry. A Workspace with its own
limits is pruned separately from the others.

### Export

- **Export on terminal disposition**: off by default. Turn it on to export
  each task when it finishes.
- **Dispositions to export**: *done*, *cancelled* and *deleted*, all on by
  default. A deleted task is only exported if an agent worked on it.

Exporting never holds up or reverses the task.

### Export Destinations

Each Destination has its own on/off switch and gets its own copy of every
Export.

- **Directory**: a **Path** on the Harmonic host. Harmonic creates it if it
  is missing and never overwrites a file in it.
- **S3-compatible**: AWS S3, MinIO or another S3-compatible store. Fill in
  **Endpoint**, **Region**, **Bucket** and **Prefix**, and turn on **Force
  path-style** if your store needs it.

**Access key ID** and **Secret access key** are optional. Leave both blank
to use the AWS default credential chain on the host. Once saved, the keys
are masked and never shown again; use the replace control to change them.

**Test Destination** writes a probe file and removes it, then shows
*Wrote and removed probe object* or the error. Save your changes first; the
button is disabled while there are unsaved edits.

Failed deliveries and failed Export builds retry after 5 minutes, 30 minutes
and 2 hours. After that, use **Export again** on the ticket page.

### Redaction patterns

The **Baseline** list shows the six patterns that always run: AWS access
keys, AWS secret keys, GitHub tokens, GitLab tokens, bearer tokens and `sk-`
API keys. You can't remove them.

Under **Added patterns**, click **+ Add pattern** and give an id (lowercase
letters, digits and dashes, unique) and a regular expression. Harmonic
rejects an invalid expression when you save. A match is replaced with
`[REDACTED:<id>]`. Patterns added in a Workspace run alongside the global
ones.

Redaction only applies to Exports. The Archive on disk stays raw.

## See also

- [Feeding it work](/work/feeding-it-work/)
- [Notifications](/work/notifications/)
- [Agent Messages](/work/agent-messages/)
- [Archive & export](/work/archive-and-export/)
