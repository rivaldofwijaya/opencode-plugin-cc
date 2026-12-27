# opencode plugin for Claude Code

[![CI](https://github.com/rivaldofwijaya/opencode-plugin-cc/actions/workflows/ci.yml/badge.svg)](https://github.com/rivaldofwijaya/opencode-plugin-cc/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**A Claude Code plugin that delegates code review and coding tasks to
[opencode](https://opencode.ai).** It adds slash commands like
`/opencode:review` and `/opencode:rescue`, so a second model reviews your work
or takes over a task instead of the same model checking its own output.

If you have been looking for something like
[codex-plugin-cc](https://github.com/openai/codex-plugin-cc) but for opencode
rather than Codex, this is that. codex-plugin-cc is the inspiration for this
project; the two solve the same problem for different backends. This is an
independent project, not affiliated with OpenAI, Anthropic, or the opencode
maintainers.

## Why use it

A model asked to review its own code tends to agree with itself. This plugin
sends the work somewhere else instead.

opencode runs as a separate process against whichever provider you configure, so
the reviewer can be Claude, GPT, Gemini, DeepSeek, Qwen, or a model running
locally under Ollama. It gets your diff and read-only access to the repository,
not the conversation that produced the code. Jobs can run in the background while
you keep working.

## At a glance

| | |
|---|---|
| **What it is** | A Claude Code plugin wrapping the opencode CLI |
| **What it does** | Second-opinion code review, adversarial review, delegated coding tasks, conversation handoff |
| **Needs** | opencode 2.6.7 or newer 2.x, Node.js 22+, one model provider |
| **Cost** | Whatever your chosen model charges. Free models work. |
| **Platform** | Developed on macOS; tests run on Linux and macOS in CI |

## What you get

| Command | What it does |
|---|---|
| `/opencode:review` | A second model reviews your change and reports findings by severity |
| `/opencode:adversarial-review` | Challenges the premises and design of the change, not its syntax |
| `/opencode:rescue` | Hands a coding task to opencode, which runs **with write access** |
| `/opencode:transfer` | Exports the current conversation into a fresh opencode session |
| `/opencode:status` | Lists this session's jobs |
| `/opencode:result` | Prints a finished job's output |
| `/opencode:cancel` | Stops a running job, or all of them |
| `/opencode:setup` | Checks and configures the binary, credentials, model, and server |

## Requirements

- [opencode](https://opencode.ai) 2.6.7 or a newer 2.x release on your `PATH`
  ([anomalyco/opencode](https://github.com/anomalyco/opencode)). opencode 1 has a
  different server API and is no longer supported. Set `OPENCODE_BIN` to use a
  specific binary.
- Node.js 22 or newer
- At least one model provider: a login, an API key in the environment, or a
  local model. `/opencode:setup` walks you
  through it.

## Install

```
/plugin marketplace add rivaldofwijaya/opencode-plugin-cc
/plugin install opencode@opencode-plugin-cc
```

Then run setup once and follow what it asks for:

```
/opencode:setup
```

It checks the binary, your credentials, the model, and the server, then stops
at the first gap it finds and tells you how to close it. Re-run it any time; it
is also the repair path. You log in with `opencode auth login` in your own
terminal; this plugin checks which providers are configured and never asks you
to paste a key into the chat.

## Commands

### Review your change

```
/opencode:review
/opencode:review --base main
/opencode:review --background
```

Reviews your uncommitted changes. If the branch is ahead of its base (its
upstream, `main`, or `master`, or whatever `--base` names), its commits are
included too. `--scope working-tree` leaves the commits out. Findings come back
ordered from critical down to info. Nothing is fixed; this is review only.

The reviewing model can only read and search inside the repository. It cannot
edit, run commands, use the network, or open `.env` files, whatever the
repository's own opencode config allows.

> **Note:** untracked files under 64 KB are sent in full unless `.gitignore`
> covers them. Check for a stray `.env` first.

> **Reviewing code you do not trust:** opencode itself loads a project's config,
> so plugins in its `.opencode/` folder and MCP servers it declares do run. Start
> Claude Code with `OPENCODE_DISABLE_PROJECT_CONFIG=1` to turn that off.

### Argue with your change

```
/opencode:adversarial-review
/opencode:adversarial-review the caching layer
```

Instead of proofreading, this argues with the thinking behind the change: a
wrong abstraction, an assumption you never stated, a simpler design you passed
over. Add a focus phrase to point it somewhere specific. Use it when the code is
correct but you are unsure it is *right*.

### Hand off a task

```
/opencode:rescue port the parser to the new API
/opencode:rescue --background migrate the test suite
/opencode:rescue --fresh
```

Gives the task to opencode with write access. This is useful when Claude Code is
stuck in a loop, or when you want a different model to attempt the work. If you
have a recent opencode thread it asks whether to continue it or start fresh;
pass `--resume` or `--fresh` to skip the question. Output comes back verbatim.

Nobody is there to answer opencode while it works, so anything your opencode
config marks `ask` is refused and the model carries on without it.

### Move the conversation over

```
/opencode:transfer
```

One-way export of the current conversation into a new opencode session, for when
you want to continue in opencode itself. No model runs until you open that
session and send a message. Work done there does not come back.

> **Note:** transfer performs no redaction. Whatever is in the transcript,
> including anything sensitive, is sent to opencode.

### Manage jobs

```
/opencode:status
/opencode:result job_1a2b3c
/opencode:cancel job_1a2b3c
/opencode:cancel --all
```

Background jobs outlive the command, and the session, that started them. `status`
and `cancel` are scoped to one Claude Code session, so resume that session to
reach its jobs. `cancel` stops the opencode session, any subagents it started,
and the worker process.

## Typical flows

**Review before you commit**

```
/opencode:review --base main
```

**Get unstuck, then collect the result**

```
/opencode:rescue --background rewrite the retry logic
/opencode:status
/opencode:result job_1a2b3c
```

**Pressure-test a design you already like**

```
/opencode:adversarial-review
```

## Automatic review on every turn

```
/opencode:setup --gate on
/opencode:setup --gate off
```

With the gate on, opencode reviews your uncommitted changes when Claude Code
finishes a turn that altered them, and blocks once on critical or high findings.
Each review spends tokens and can add up to about two minutes. Off by default.

## Choosing a model

`/opencode:setup` writes your choice to opencode's own config, so it is shared
with the opencode CLI rather than duplicated here. Any provider opencode
supports works, including local models via Ollama.

Weak free models are the most common cause of disappointing reviews. They often
return nothing at all, which the plugin reports as "the model returned no
output" instead of treating it as a failed review.

## FAQ

### How is this different from codex-plugin-cc?

Same idea, different backend. codex-plugin-cc delegates to OpenAI's Codex, and
this delegates to opencode, which is provider-agnostic, so you pick the
reviewing model instead of being tied to one vendor. codex-plugin-cc came first
and inspired this project.

### Do I need a paid API key?

No. Any provider opencode supports works, including free-tier models on
OpenRouter and fully local models through Ollama. Free models are noticeably
weaker at structured review, though.

### Does it send my whole conversation anywhere?

Only `/opencode:transfer` does, and it says so before it runs. `review`,
`adversarial-review`, and `rescue` send the diff or the task text, not your
Claude Code transcript.

### Can I use it with a local model?

Yes. `/opencode:setup` can point opencode at Ollama, and then everything runs on
your machine.

### Does it work on Linux or Windows?

The test suite runs on Linux and macOS in CI. Day-to-day use has only been
exercised on macOS. See [Known limits](#known-limits). Windows is untested.

### Is it the same as running opencode myself?

You could, but you would be copying diffs between two tools by hand. The plugin
handles the diff, job tracking, background execution, cleanup, and getting the
output back into your Claude Code session.

## Testing

| Command | What it runs | Cost |
|---|---|---|
| `npm test` | Unit + integration against a fake opencode binary | free, no network |
| `npm run test:isolated` | The real opencode binary in a throwaway HOME, driven by a scripted local model | free, no tokens |
| `OPENCODE_LIVE=1 npm run test:live` | Review, adversarial review, task, the background job lifecycle, the tool counter, and transfer against real credentials | spends tokens |

`npm test` is the suite to run on every change. The live suite is opt-in and
runs one file at a time. `OPENCODE_LIVE_MODEL` sets the model for it;
`OPENCODE_LIVE_TOOL_MODEL` overrides just the tool-counter test, for when the
default model does not call tools reliably.

## Known limits

- Developed and used on macOS. The hermetic suite runs on Linux in CI, but the
  plugin has not been exercised end to end against a real opencode server there.
- Tested against opencode 2.6.7. Newer 2.x releases are accepted but may differ.

## License

MIT. See [LICENSE](LICENSE).
