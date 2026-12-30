---
title: Harnesses
description: The coding agents Harmonic drives (Claude Code, Codex, Copilot, OpenCode, and Antigravity), how to log in to each, and how to configure them in Harmonic.
---

A **harness** is the coding agent Harmonic runs to do the work. Harmonic
drives five, all over ACP, and they're interchangeable: pick one as a
Workspace or Task default and Harmonic uses it for that work.

| Harness | What it is |
| --- | --- |
| **Claude Code** | Anthropic's Claude Code CLI. |
| **Codex** | OpenAI's Codex CLI. |
| **Copilot** | GitHub Copilot's CLI. |
| **OpenCode** | The OpenCode CLI (open-source, many providers). |
| **Antigravity** | Google's Antigravity CLI (`agy`). Install `agy` on the machine Harmonic runs on. |

## Logging in

Harmonic doesn't manage agent accounts. Each harness uses its own CLI
login, so you sign in once on the machine Harmonic runs on with your own
subscription or account, and Harmonic reuses that session. An API key set in
the harness's Environment setting works instead of a login where you'd rather
use one. Antigravity's two logins bill differently; see [Antigravity](#antigravity).

| Harness | Sign in with | Or set |
| --- | --- | --- |
| Claude Code | `claude` CLI login | `ANTHROPIC_API_KEY` |
| Codex | `codex` CLI login | `OPENAI_API_KEY` |
| Copilot | `copilot login` (your Copilot subscription) | a PAT with the **Copilot Requests** permission (`COPILOT_GITHUB_TOKEN`) |
| OpenCode | `opencode auth login` | the provider key that login stores |
| Antigravity | `agy login` (Google account, uses your Google plan quota) | `GEMINI_API_KEY` (billed per token to the Gemini API) |

For Copilot on a shared or headless box the login may live in the system
keychain, so run `copilot login` once as the user Harmonic runs as, or set
a token. If a harness isn't signed in, its work stops with an
authentication error rather than running. If a harness starts but never
finishes its handshake, the attempt fails with a handshake timeout after
2 minutes. Harmonic has no setting for this limit.

## Antigravity

Antigravity runs through Google's `agy` CLI.

### Install

On Linux or macOS, install `agy` as the user Harmonic runs as:

```sh
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

This installs `agy` to `~/.local/bin/agy`. Check it with `agy --version`. It
must be on the PATH of the user Harmonic runs as, on the machine Harmonic runs
on.

### Log in

Choose one. They bill differently.

- **Google account.** Run `agy login` as the user Harmonic runs as. On a
  headless or SSH machine, run `agy login --no-browser`: it prints a URL and
  asks for the code. Check the login with `agy login --status`. Usage counts
  against your Google plan's quota. `agy usage` shows what remains. See the
  [Antigravity plans](https://antigravity.google/docs/plans).
- **API key.** Create one at [Google AI Studio](https://aistudio.google.com/apikey),
  then set `GEMINI_API_KEY` in the Environment setting of the Antigravity
  Harness in Harmonic. Usage is billed per token to your Gemini API account,
  not your Google plan.

While `GEMINI_API_KEY` is set in the Harness, Harmonic uses it even if there is
a Google login. Remove it to go back to the Google login. A `GEMINI_API_KEY`
found only in Harmonic's own environment is ignored and not passed to `agy`, so
runs never move to paid billing unnoticed. With neither a login nor a key, the
Attempt fails with a message saying how to log in. If Antigravity rejects the key
or hits another error, the Attempt fails with Antigravity's own message.

Harmonic masks the key in events, transcripts and error messages. The dollar
costs Harmonic shows for Antigravity are API rates, including with a Google
login.

### Unattended access

Unattended Attempts run `agy` with `--dangerously-skip-permissions`, so they
don't stop for prompts. Conversations still ask. There is no setting for this.

### Models

Antigravity offers 21 models: 15 Gemini and 6 Claude. Each reasoning effort is
its own model, so you pick the effort by picking the model. For example,
`gemini-4-neon-low` and `gemini-4-neon-high` are separate entries. The default
is `gemini-4-neon-high`.

| Model | Efforts |
| --- | --- |
| `gemini-4-neon` | low, medium, high, xhigh |
| `gemini-4-carbon` | low, medium, high |
| `gemini-4-hydrogen` | low, medium, high, xhigh |
| `gemini-helium` | low, medium, high, xhigh |
| `claude-opus-5-5` | low, medium, high |
| `claude-sonnet-5-5` | low, medium, high |

Append the effort to the model name to get the id, for example
`claude-opus-5-5-high`.

Antigravity also runs its own Subagents on models you can't pick, such as
`gemini-3.5-flash-lite`. They are listed in Settings as **Subagent only**, so
their cost is still counted. If a Subagent runs on a model with no price, its
tokens still count towards Usage and the Cost is shown with `≥`.

Antigravity is not available on Kubernetes Execution Targets yet.

## Configuring a harness in Harmonic

Each harness has a block on the settings page. The defaults work out of
the box; the settings you're likely to touch are the models:

| Setting | What it's for |
| --- | --- |
| How it launches | How Harmonic starts the agent. Set correctly out of the box; change only for a custom install. |
| Environment | Extra values passed to the agent, e.g. an API key instead of a CLI login. |
| Models | The models this harness runs, with their prices. Tick **Subagent only** for one that should be priced but never offered as a choice. |
| Default model | The one used when a ticket doesn't choose its own. |
| Permission mode | How an unattended Attempt handles the harness's permission requests. |

Pick a harness and model per ticket, set them as a workspace default, or
let a tracker label choose them with
[Routing Labels](/run/settings/#routing-labels). See
[Settings & overrides](/run/settings/).

### Model names in the app

The app shortens Claude model ids to a readable name. For example,
`claude-opus-5-5` appears as **Opus 5.5**, and `sonnet-5` as **Sonnet 5**, on
the Board, the ticket page and the Retry dialog. The id itself is unchanged,
and it is the id Harmonic sends. Other models appear by their id. Harnesses
appear as Claude, Codex, Copilot, OpenCode and Antigravity.

### Model choice and cost

Harmonic shows a live dollar cost on every agent's work, based on the
model it used. It knows the prices of the models these harnesses ship
with; if you add one it doesn't know, add its price too, or that work
shows as cost-incomplete rather than a misleading zero. See
[Settings & overrides](/run/settings/#prices).

A note on Copilot: on an auto-only plan it may accept a model you pick and
then quietly serve a different one. Harmonic flags that on the ticket so
you can see the swap rather than being misled about which model ran.

### Unattended permission modes

The **Permission mode** control applies to unattended Attempts only: work
Harmonic starts from a ticket while no one is there to approve a prompt. It
does not change a [Conversation](/work/conversations/), where a
person can choose whether to approve actions as they happen.

The modes differ by Harness.

| Harness | Mode and default | What it means |
| --- | --- | --- |
| **Claude Code** | **Auto** (default) or **Bypass Permissions** | Auto lets Claude's permission classifier decide which actions need approval. Bypass Permissions disables that classifier and runs without permission prompts. |
| **Copilot** | **Agent** (default), **Plan**, or **Autopilot** | Harmonic shows the modes Copilot advertises over ACP. The available modes can change with the installed Copilot version. |
| **Codex** | No setting | Unattended work runs with full access. |
| **OpenCode** | No setting | Unattended work runs with full access. |
| **Antigravity** | No setting | Unattended Attempts skip permission prompts. Conversations still ask. |

Codex, OpenCode and Antigravity have no control because their unattended runs are already
configured for full access. For Claude, **Auto** is the default, so existing
setups keep the classifier unless you deliberately choose **Bypass
Permissions**.

ACP controls this separately from a harness's command-line flags. In
particular, Claude's `--dangerously-skip-permissions` CLI flag is ignored
when Harmonic drives it over ACP. Choose **Bypass Permissions** in the
Harness settings instead.

Harmonic records the effective permission mode on each Attempt's
[timeline](/work/steering-the-fleet/#the-timeline). If a configured
mode is unavailable from the installed harness, it selects a suitable
unattended mode and marks the requested-to-effective fallback there.
