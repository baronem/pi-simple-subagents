# pi-simple-subagents

One-shot background subagents for [Pi](https://pi.dev): a single `subagent` tool lets the primary agent delegate a scoped task to a short-lived worker Pi process, continue working, and collect the answer later. No interactive panes, no nested delegation, no worktrees, no ongoing worker conversations.

Workers run in the shared checkout in their own named session forks (`SUBAGENT: <name>`, visible in `/resume`) and report once. A widget below the editor shows one row per active worker, with its type, current activity, and activity and total elapsed times.

## Install

Install or update from GitHub:

```bash
pi install git:github.com/baronem/pi-simple-subagents
pi update git:github.com/baronem/pi-simple-subagents
```

For a local install, run `pi install .` from the root of the standalone `pi-simple-subagents` clone.

The `subagent` tool is registered only in persistent primary sessions. It is unavailable with `--no-session` and is never registered in workers.

The `research` and `full` types need [`pi-web-tools`](https://github.com/baronem/pi-web-tools) installed and enabled in Pi's package settings. Nothing is installed implicitly; if it is missing, those worker types fail with an explanatory inbox message.

## The `subagent` tool

One tool, four actions selected by `action`. Tool rows are compact by default; press `Ctrl+O` to expand them and see the full task, arguments, and result.

| Action | Required fields | Optional fields | Returns |
| --- | --- | --- | --- |
| `start` | `jobs` (1–5 entries) | — | `{ jobs: [{ jobId, name, state: "running" }, ...] }` |
| `status` | — | — | `{ capacity, active, unread }` |
| `result` | `jobId` | — | `{ jobId, name, outcome, finishedAt, message }` |
| `cancel` | `jobId` | — | `{ jobId, name, state }` |

### Per-job file scopes

Local file access is unrestricted by default through the tools the worker type provides. In each `jobs` entry, set `readScope` and/or `writeScope` to an object with exactly one non-empty `allowlist` or `denylist`, for example:

```json
{
  "action": "start",
  "jobs": [{
    "name": "Update the parser",
    "task": "Fix parser diagnostics and update the tests.",
    "type": "edit",
    "context": "fresh",
    "readScope": { "allowlist": ["src/**", "test/**", "package.json"] },
    "writeScope": { "denylist": ["src/generated/**"] }
  }]
}
```

An allowlist permits only paths that match any entry; a denylist blocks paths that match any entry. Omit either rule to leave that operation unrestricted. Paths can be exact or picomatch globs, relative to the worker's working directory or absolute. Dotfiles participate in matching. Escape glob metacharacters when naming a literal file: use `"report\\(1\\).ts"` in the JSON list to match `report(1).ts`. A pattern can name a file that doesn't exist yet.

Both the requested path and its resolved target must satisfy the rule, including when creating files through symlinked directories. The `edit` tool checks both scopes if set; the `write` tool checks only `writeScope` if set.

`scout` and `research` enforce read scopes; a valid write scope has no effect on either. Research web tools are unchanged. `edit` enforces both scopes. `full` rejects either scope because Bash, MCP, and codemode can bypass tool-level checks. Invalid rules are rejected before launch. The worker sees its effective rules before the task; if scope setup fails, the task is not sent and the job reports a startup failure.

With a read scope, `grep` needs ripgrep in Pi's managed bin directory or on `PATH`. Directory searches skip child symlinks and search permitted files in batches as they are discovered, so reaching a limit can stop discovery early. Because ripgrep searches explicit file operands, scoped directory searches can report binary matches that stock directory searches skip. `find` and `ls` still list filenames outside the read scope.

This is tool-level enforcement, not a filesystem sandbox. It does not restrict inherited history, project resources, or web tools, and does not protect against external filesystem races or hard-link aliases.

### Starting jobs

Use `jobs` even for one worker. Each entry requires `name`, `task`, `type`, and `context`. Batch independent tasks and avoid overlapping edits.

```json
{
  "action": "start",
  "jobs": [
    { "name": "Trace parser errors", "task": "Find where parser errors are formatted.", "type": "scout", "context": "fresh" },
    { "name": "Review parser tests", "task": "Identify gaps in parser test coverage.", "type": "scout", "context": "fresh" }
  ]
}
```

Admission is all-or-nothing: malformed arguments, invalid action inputs, or insufficient capacity start no jobs. Nothing is queued. An accepted batch returns one ID per job in input order without waiting for startup. `running` means accepted; startup failures are reported per job and don't stop siblings. Each `inherit` job gets its own fork from the same pre-call history. When a worker finishes, a short notice (name, job ID, outcome — never the worker's answer) goes to the primary immediately if idle, or waits until the current run ends if busy. If there's no other work, the primary can end its turn instead of polling or repeating the delegated work, then call `result` when the completion notice arrives. Escape can clear a queued notice without erasing the inbox result. Use `result` to read the answer any number of times.

Malformed arguments are rejected by tool validation before the extension dispatches the action; no coded envelope is promised for those errors. Structurally valid calls rejected by the extension return a stable `{ code, message }` payload: `invalid_input`, `at_capacity`, `unknown_job`, `result_not_ready`, `inbox_unavailable`. A worker that fails or is cancelled is **not** a tool error — reading its stored `failed`/`cancelled` outcome with `result` succeeds.

### Worker types

Types describe *tools*, not difficulty or judgment. Choose the narrowest type that has everything the task needs.

| Type | Tools |
| --- | --- |
| `scout` | `read`, `grep`, `find`, `ls` |
| `research` | scout + `websearch`, `webfetch` |
| `edit` | scout + `write`, `edit` (no shell, no web) |
| `full` | `read`, `bash`, `edit`, `write`, `websearch`, `webfetch`, `codemode`, MCP (`mcp__*`) |

`context` is `fresh` (preferred; new conversation, no parent history) or `inherit` (fork including the primary's conversation up to the launch). Either way the worker gets normal project instructions (`AGENTS.md`) and skills, uses its own type's tools and its own model selection, and the primary's session is left untouched. Workers share the primary's working directory — edits are visible immediately, with no isolation or rollback on cancel, so avoid overlapping concurrent edits.

Presets select tools, not OS permissions. File scopes only narrow the filesystem tools of the worker types that support them.

### Lifecycle

- Up to **5** concurrent workers. A `cancelling` worker still holds its slot until it actually stops.
- There is **no automatic timeout**. Cancel explicitly with `cancel`; cancellation is idempotent, and cancelling a finished job just reports its outcome.
- Interrupting the primary with Escape does not affect workers. Committing to a session switch (`/resume`, `/fork`, `/new`), changing branches with `/tree`, reloading, or quitting Pi cancels the outgoing session's workers silently (records are saved; no notice wakes the new session/branch). Opening a picker and dismissing it cancels nothing.
- Completed workers' transcripts remain as reopenable `SUBAGENT:` sessions in `/resume`; reopening one does not restart the job.

## Results inbox

Finished messages persist per primary session at
`<agent-dir>/pi-simple-subagents/inbox/<main-session-id>.json`, keyed by job ID:

```json
{ "def456": { "name": "Trace cache", "outcome": "completed", "finishedAt": "2026-12-13T18:03:20Z", "read": false, "message": "…" } }
```

The primary collects results with `subagent result`; `status` lists unread summaries without reading bodies or marking anything read. The inbox survives restarts and session switches; reopening a session never replays notices. Deleting a Pi session does not delete its inbox file.

## Model selection (optional)

Per-type model and thinking level can be configured user-wide in `<agent-dir>/pi-simple-subagents/settings.json` (no per-project settings, no per-call overrides):

```json
{
  "types": {
    "scout": { "model": "openai/gpt-5-mini", "thinking": "low" },
    "research": { "model": "openai/gpt-5" }
  }
}
```

| Settings | Worker uses |
| --- | --- |
| No usable `model` (including `thinking` alone) | Primary's active model + thinking at dispatch; configured `thinking` ignored |
| `model` only | Configured model + Pi's default thinking level for that selection |
| `model` + `thinking` | Both as configured |

One fallback exists: if a *configured* model is known to the primary but cannot be loaded in the worker because its provider/model is unavailable there (for example, a provider registered by an extension workers do not load), the same job retries once with the primary's captured model and thinking level — the task has not been sent yet at that point, and the job, slot, and fork are reused. If the fallback also fails, one `failed` result names both models. There is no other fallback, and no third model is ever substituted.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit
npm test            # unit tests (node:test via tsx)
npm run test:rpc    # isolated RPC integration checks against the installed Pi CLI
npm run test:tui    # isolated TUI smoke check (drives the real TUI in a pty)
```

The scoped `grep` tests need `rg` on `PATH`. `test:rpc` uses a deterministic loopback fixture provider and disposable `HOME`/agent/session/checkout directories; it never touches your live Pi profile. It verifies the four presets against real worker requests, file-scope enforcement and startup failure without dispatch, MCP/codemode paths for `full`, model/thinking selection, cancellation (including forced process-tree cleanup), notice delivery, session-switch behavior, and `--no-session` non-registration. Web-dependent RPC checks use the sibling `pi-web-tools` checkout or the directory set in `PI_WEB_TOOLS_DIR`.

## Limitations

- Targets Pi **1.10.0**. Workers are headless Pi RPC children spawned with the same installed CLI (resolved from the Pi package directory).
- Platform scope: **Linux is the supported setup** — it needs `node`, `flock`, and `ps` on PATH (the inbox lock is a kernel `flock`; forced cleanup snapshots the process tree via `ps`). macOS process helpers remain in the code but are unverified on that platform (its locking path needs a compatible `flock` executable). Windows is unsupported: the `subagent` tool is not registered there. Forced cleanup reaps worker processes; it is not a sandbox or a timeout. An unexpected worker exit can publish a `failed` result while its slot stays reserved. The slot is freed only once the worker and its tracked descendants are confirmed stopped (zombies count as stopped); if cleanup cannot be confirmed, the slot stays occupied and a diagnostic is surfaced.
- A primary model provided by an extension the worker does not load cannot be used by a fallback worker; that surfaces as a startup failure rather than loading unrelated extensions into the worker.
- There is no wait/poll requirement, live transcript viewer, or worker conversation: collect results with `result`, inspect transcripts via the saved forks.
