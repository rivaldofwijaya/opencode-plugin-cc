---
description: Check and configure opencode for this plugin — binary, credentials, model, and server.
argument-hint: "[--gate on|off] [--status] [--repair]"
allowed-tools: Bash, AskUserQuestion
---

Arguments: $ARGUMENTS

If the user passed `--gate on|off`, run
`node "${CLAUDE_PLUGIN_ROOT}/src/opencode-companion.mjs" gate --on` or
`node "${CLAUDE_PLUGIN_ROOT}/src/opencode-companion.mjs" gate --off`, print
stdout verbatim, and stop. When turning it on, add that each turn that changes
code then costs one model review and can take up to about two minutes.

If they passed `--status`, run
`node "${CLAUDE_PLUGIN_ROOT}/src/opencode-companion.mjs" doctor`, print
stdout verbatim, and stop. If they passed `--repair`, run
`node "${CLAUDE_PLUGIN_ROOT}/src/opencode-companion.mjs" repair`, print
stdout verbatim, and stop.

The underlying gate status form is also available when needed:
`node "${CLAUDE_PLUGIN_ROOT}/src/opencode-companion.mjs" gate --status` prints
the bare value `on` or `off`, with no sentence around it.

Otherwise run the full onboarding:

**1. Diagnose.** Run:
`node "${CLAUDE_PLUGIN_ROOT}/src/opencode-companion.mjs" doctor --json`

Read the JSON report. If `ok` is true, run
`node "${CLAUDE_PLUGIN_ROOT}/src/opencode-companion.mjs" doctor`, print that
stdout verbatim, and stop — everything is already configured.

**2. Binary or version gap.** If `binary.ok` or `version.ok` is false, show the
reported gap, tell the user how to install a supported opencode release for their
platform, and stop. Do not attempt the install yourself.

**3. Provider gap.** `auth.providers` lists the providers opencode can use now.
If `auth.ok` is false, or the user wants a provider that is not listed, ask with
`AskUserQuestion` which one to use. Offer what is already reachable first: a
provider in `auth.providers`; one named in `auth.envHints` (its key is already in
the environment); a local Ollama if `http://127.0.0.1:11434` answers.

- **Listed, or key in the environment:** no login is needed. Go to step 4.
- **Ollama:** no login is needed. With the user's agreement, add this to their
  opencode config, with one `models` entry per pulled model, then go to step 4:

  ```json
  "providers": {
    "ollama": {
      "package": "@ai-sdk/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:11434/v1" },
      "models": { "<model>": { "capabilities": { "tools": true } } }
    }
  }
  ```

- **Any other provider:** print its key page URL if it uses API keys, and ask the
  user to run `opencode auth login` in a separate terminal, then re-run
  `/opencode:setup`. Not with a `!` prefix: that puts what they type into this
  conversation.

Never ask the user to paste the key to you, never run `opencode auth export`, and
never echo a key.

**4. Model gap.** If `model.ok` is false, or step 3 sent you here, run
`node "${CLAUDE_PLUGIN_ROOT}/src/opencode-companion.mjs" models --provider <provider>` and ask with
`AskUserQuestion` which model to use, populating the options from that real list.
Then run:

`node "${CLAUDE_PLUGIN_ROOT}/src/opencode-companion.mjs" set-model --model <provider/model> --scope global`

Use `--scope project` instead only if the user asked for a repo-local setting.

**5. Verify.** Run
`node "${CLAUDE_PLUGIN_ROOT}/src/opencode-companion.mjs" doctor` and print its
stdout verbatim. The report `set-model` prints does not start the server, so it
cannot tell whether the provider works. Never assert that setup succeeded without
a fresh full doctor report.

For these companion calls, exit code `1` is a reported gap, `2` is an invalid
invocation, and `3` is an unexpected crash. Preserve companion stdout verbatim
and surface stderr unchanged. The `doctor --json` gap case is the exception
specified by the companion: it writes only the JSON report to stdout, with no
stderr, so read that report before reacting.
