---
title: Home Repos
description: Run Harmonic in a folder that holds several git repositories, and let one ticket change any of them.
---

A **Home Repo** is a Workspace whose folder is a git repository, with other
independent git repositories cloned inside it. The Home Repo usually holds the
docs, the skills and often the tickets. The other repositories are its
**Child Repos**.

One Workspace has one board and one tracker, both the Home Repo's. A ticket can
change any of the repos. Merges and pull requests then cover each repo it
changed.

:::caution[Existing Workspaces]
If a Workspace already has a gitignored clone inside its folder, Harmonic
starts including that clone after the upgrade. Every Child Repo is on by
default, so each ticket running in worktree mode now checks it out too. That
costs disk space and time. Nothing merges there unless an agent commits in it.
To leave it out, switch it off in the Workspace's
[Child Repos list](#the-child-repos-list).
:::

## Set up a Home Repo

1. Make sure the Workspace's folder is a git repository. This is the Home Repo.
2. Clone each repo inside it. For example:

   ```sh
   git clone git@github.com:acme/api.git services/api
   ```

3. Add each folder to the Home Repo's `.gitignore`, for example `/services/api/`
   and `/services/web/`. Commit the change to the Home Repo's base branch.
   Harmonic does not edit `.gitignore` for you.
4. In each clone, check out the branch you want merges to go to. This is that
   repo's base branch. The repos can differ, for example `main` in one and
   `trunk` in another.
5. Point the Workspace's **Working directory** at the Home Repo. You set it in
   the **General** tab, **Identity** section.
6. In the Workspace's settings, open the **Integrations** tab and its **Code**
   step. Each clone should appear under **Child Repos** with its switch on.

## The Child Repos list

The list shows one row per clone that Harmonic found below the Working
directory. Each row has:

- a switch, on by default, to include or leave out that repo
- the folder path
- the branch checked out in that folder
- the forge detected from its `origin` remote, with a **Detected** chip. If
  Harmonic can't tell, it reads "None detected from the origin remote".
- a select to override the forge for that repo. It starts on **Detected from
  origin**.

Submodules, linked worktrees and `node_modules` are not listed. Nor are clones
outside the Working directory. The list is hidden when no clones are found.

A clone that can't be used shows an **Unusable** chip. Its switch is off and
can't be changed. The row says why, and how to fix it:

- **Not gitignored.** The Home Repo doesn't ignore the folder. Copy the line
  shown, add it to the Working directory's `.gitignore` and commit it.
- **Detached HEAD.** The clone has no branch checked out. Check out a branch in
  that folder.
- **Whitespace in the path.** The folder name contains a space, tab or newline.
  Rename the folder.

## What a multi-repo ticket does

- **Worktree mode.** The ticket gets a worktree of the Home Repo. It also gets
  a worktree of each switched-on Child Repo, at the same relative path. Every
  one of them is on the branch `harmonic/task-<id>`. See
  [Branches & worktrees](/work/branches-and-worktrees/).
- **Fixed at start.** The set of repos and each repo's base branch are recorded
  when the ticket starts. Changing the list or a base later doesn't change a
  ticket that has already started.
- **Agent instructions.** The agent is told each repo's path and base branch.
  It is asked to commit in every repo it changes.
- **Changed files.** The Ticket page groups the changed files by repo.
- **Merging.** Every changed repo merges, or none does. Unchanged repos are
  skipped. If one merge can't be built, nothing is published, and the ticket
  escalates and names the repo. An interruption while publishing is the one
  exception, covered in [Limits](#limits). See
  [Review & merge](/work/reviewing-and-merging/#completion-and-merging).
- **Direct mode.** The agent works in the live checkouts of the Home Repo and
  each Child Repo. Its commits go straight onto each checked-out branch. See
  [Branches & worktrees](/work/branches-and-worktrees/#direct-mode).

## Pull requests

With the `open-pr` step, Harmonic opens one pull request per changed repo. Each
one links to the others and to the ticket. The Ticket page lists them by repo.
A retry reuses any pull requests that are still open. Merging them is up to
you.

## Epics

An Epic creates an `epic/<ref>` branch in every switched-on repo. Members merge
into it. The whole Epic is verified with every repo present, then merged into
every repo it changed, or into none, with the same exception as a ticket. A
Child Repo you switch on while the Epic is running gets its branch on the next
tracker poll. See [Epics](/work/epics/).

## Run a command in each changed repo

Each script step gets `HARMONIC_CHANGED_REPOS`. It lists the changed repos,
separated by spaces. The paths are relative to the folder the script starts in.
`.` is the Home Repo. A script runs once, so loop over the list:

```yaml
- id: test
  run: for repo in $HARMONIC_CHANGED_REPOS; do (cd "$repo" && npm test) || exit 1; done
```

The parentheses run each `cd` in a subshell. Each loop then starts from the
same folder. Without `|| exit 1`, the loop's exit status is the status of its
last command. So only the last repo's failure would fail the step.

The Home Repo appears as `.`. If it has no tests, the loop must skip it. This
variant handles each repo differently:

```yaml
- id: test
  run: |
    for repo in $HARMONIC_CHANGED_REPOS; do
      case "$repo" in
        .) ;;  # docs and skills only, nothing to test
        services/web) (cd "$repo" && npm run test:e2e) || exit 1 ;;
        *) (cd "$repo" && npm test) || exit 1 ;;
      esac
    done
```

See [Workflows](/work/workflows/#run-a-command-in-each-changed-repo) for where
these scripts go.

## Limits

- **Nested layout only.** Clones must sit inside the Working directory. A clone
  next to the Home Repo, outside its folder, is not picked up.
- **Kubernetes execution.** Each Child Repo needs an `origin` on the same host
  as the Home Repo's. Otherwise the ticket escalates before the agent runs, and
  the reason names the Child Repo. Move its remote, or switch it off.
- **Publishing is not one step.** Harmonic builds every merge before it moves
  any base branch. Git can't update several repos at once, though. If publishing
  is interrupted, some repos can be merged and others not until a retry finishes
  the rest. The escalation lists which were merged and which weren't.
