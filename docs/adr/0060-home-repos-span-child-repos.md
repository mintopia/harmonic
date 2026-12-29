# Decision: A Home Repo's Tasks span its Child Repos, one branch per repo, merged all or nothing

Status: accepted
Date: 2026-12-29

A Workspace whose directory contains other independent git repositories is a
**Home Repo**, and those repositories are its **Child Repos**. A Task can change
any of them. Its worktree holds a worktree of every repo on the same branch
name, and its Merge publishes only when every changed repo's merge is built.

## Context

The [home repo pattern](https://www.aihero.dev/the-home-repo-pattern) keeps
shared docs, skills and often the issue tracker in one repository and does the
work in others. In the nested variant, those others are cloned inside the home
repository and gitignored. They are not submodules.

Harmonic assumes one repository per Workspace (ADR-0001, ADR-0009), so the
nested variant fails in three ways:

- A Task worktree does not contain the Child Repos, because git does not check
  out ignored directories.
- Work in a Child Repo is invisible: ignored paths never count as changes, a
  candidate or a diff.
- Removing a worktree deletes any clone made inside it, unpushed commits
  included.

## Decision

### Workspace and detection

- **One Workspace, one board, one Resolved Tracker**: the Home Repo's own.
- **Child Repos are detected on disk**: any directory below the Working
  Directory with its own `.git` directory, at any depth. Submodules, linked
  worktrees, `node_modules` and repositories inside a Child Repo do not count.
- **Each is on by default**, with a switch in Workspace settings.
- **A Child Repo that is not gitignored, has a detached HEAD, or has whitespace
  in its path is unusable**, and settings say why. Whitespace is excluded
  because `HARMONIC_CHANGED_REPOS` is separated by spaces. Harmonic does not
  edit the ignore rules itself.
- **Each Child Repo has its own Code Repository** (ADR-0046), detected from its
  `origin` and overridable.
- **A Child Repo may also be its own Workspace.** Direct-mode Tasks queue when
  their directories overlap.

### Execution

- **The repo set and each repo's base are recorded when the Task starts.** A
  base is the branch checked out in that repo, so they can differ.
- **Worktree mode** creates a worktree of the Home Repo and, at its usual path,
  of every switched-on Child Repo, all on `harmonic/task-<id>`.
- **Direct mode** works in the live checkouts, as before.
- **Every change check covers every repo**: uncommitted work, candidate, diff,
  and the revisions a Critic receives.
- **Commands run once from the top**, with `HARMONIC_CHANGED_REPOS` listing the
  changed repos' paths, separated by spaces, with `.` for the Home Repo. A
  repo counts as changed when it has uncommitted work or commits of the Task's
  own, and still does once those are merged. `post-merge-check` gets the same
  layout at each repo's base, in a temporary checkout.
- **A bundled Prompt Library entry** tells agents and Critics each repo's path
  and base branch, and to commit in every repo they change.
- **Cleanup keeps a worktree** holding a clone Harmonic did not create if that
  clone has unpushed or uncommitted work, and Operations shows it.

### Merge and publication

- **All or nothing.** The merge is built in every changed repo, conflict turns
  included, before any base moves. One failure publishes nothing and escalates,
  naming the repo. Each repo otherwise follows ADR-0040 under its own mutex.
- **Publication is idempotent.** A rerun skips repos already merged.
- **`open-pr` opens one PR per changed repo**, linked to each other and the
  ticket. A rerun reuses open PRs.
- **Epics** create `epic/<ref>` in every switched-on repo up front, and
  integrate by the same rule.

### Kubernetes Execution Targets

- **The pod clones every switched-on repo** and checkpoints each changed one.
- **One pass per repo**, in the existing format (ADR-0056).
- **Child Repos must have a remote on the Home Repo's host**, because a
  Repository Proxy holds one upstream credential. Otherwise the Task refuses to
  start and names the Child Repo.
- **An Epic's integration branch is published for Members that run in
  Kubernetes** (#1072). A pod cannot reach the local `epic/<ref>`, so Harmonic
  brings the local and `origin` copies to the same commit in every repo before
  the pod starts, before a rebase step, before and after its merge, and before
  the Epic is verified and integrated. Retiring the branch deletes the `origin`
  copy too, unless it holds commits Harmonic never merged. If `origin` already
  has the branch with commits Harmonic did not put there, the Member escalates
  rather than adopting them. An Epic whose
  Members never run in Kubernetes is never pushed and its `origin` is never
  contacted. The timeline records `branch-published` and `branch-unpublished`.

## Considered options

- **Sibling repositories**, the pattern's usual layout: out of scope. They sit
  outside the Working Directory, so worktrees would need a recreated parent.
- **One Workspace per Child Repo**: needs tickets routed out of the Home Repo's
  tracker, and cannot express a change across repos.
- **One target repo per Task**: keeps today's merge, but splits each cross-repo
  change into dependent tickets.
- **Merging each repo independently**: leaves repos out of step after any
  conflict.
- **A committed manifest**: the pattern defines none, and detection needs no
  setup.
- **A pass covering several repos**: every deployed proxy would need upgrading
  first.
- **Refusing a Kubernetes workflow for Epic Members**: leaves Epics unable to use
  Kubernetes at all, when publishing the branch is enough.

## Consequences

- Git cannot update refs in separate repositories atomically. A crash or failed
  write during publication can leave some repos merged until the rerun.
- An existing Workspace with a stray gitignored clone starts including it after
  the upgrade. Nothing merges there unless an agent commits.
- Each Task checks out every switched-on Child Repo, which costs disk and time.
- A Workspace with no switched-on Child Repos behaves as before.
- The Epic branch starts from the local default branch, so commits there that
  were never pushed are pushed to `origin` along with it.

## Supersedes

None. Amends ADR-0001 (one repository per Workspace; the scope of a Merge),
ADR-0039 (Epic integration spans repos), ADR-0046 (one Code Repository per
Workspace) and ADR-0056 (one repository per pod).
