---
name: opencode-server-runtime
description: Use when an opencode job hangs, the broker will not start, a port is stuck, or job state looks wrong.
---

The plugin uses a small broker around `opencode serve`. It spawns one broker per
shared endpoint using the lockfile `lock` and records the endpoint in the
portfile `port.json` under
`${XDG_STATE_HOME:-$HOME/.local/state}/opencode-plugin-cc/broker/`.
References are tracked for Claude Code sessions and job workers. The broker is
shut down when the last live reference releases it.

A job you cannot see is not the same as a job that has died. Job records are
namespaced by Claude Code session ID, so answer the session question first:

- **Wrong session.** Another Claude Code window's jobs are invisible here by design.
  Run `status`, `result`, or `cancel` from the session that started the job. If that
  session has ended, its background jobs are still running: resume it to reach them.
  Repair does not make another session's job visible, and must not be used to try.
- **Right session, job still running.** Wait, or fetch the result later. A dropped SSE
  stream is not the end of it: the worker reconnects with backoff while the job
  continues server-side, asks the server where the job stands, and recovers the answer.
  A job stays `running` while a subagent it started is still working.
- **Right session, owner probably gone.** `status` prints the last-known state, not a
  live pid check, so a job whose owner crashed still shows `running`. Run `repair` to
  settle it. It re-checks every running job, marks the dead ones stale, and leaves live
  ones alone. The next Claude Code session start does the same check.

When the broker will not start, first run `/opencode:setup --status`. It names an
unsupported opencode version (this plugin needs 2.6.7 or a newer 2.x) or a missing
binary, which repair cannot fix.

Otherwise, for a stuck port or inconsistent state, run `/opencode:setup --repair`, or
`node "${CLAUDE_PLUGIN_ROOT}/src/opencode-companion.mjs" repair`. Repair reaps an
orphaned broker endpoint and its stale ownership/reference state, marks running jobs
whose execution owners are gone as stale, and removes expired terminal job records.
It does not clear a live broker just because repair was requested.
