# pi-simple-subagents v2

Delegate one-shot background jobs from Pi. Workers share the current checkout, have their own saved sessions, and return answers to the primary session's inbox. There are no worktrees, rollbacks, nested workers, or ongoing worker conversations.

## Install and configure

```sh
pi install git:github.com/baronem/pi-simple-subagents
```

For a local clone, run `pi install .` from the package directory. This version targets Pi 1.10.0 on Linux and requires `flock` and `rg` for inbox locking and scoped search. It replaces the old preset API and settings without a migration layer.

Create `<agent-dir>/pi-simple-subagents/settings.json`:

```json
{
  "models": {
    "quick": {
      "description": "File lookups, summaries, and narrow reviews.",
      "model": "openai/gpt-5-mini",
      "thinking": "low"
    }
  },
  "capabilities": {
    "web": {
      "description": "Search the public web and fetch pages.",
      "packages": ["git:github.com/baronem/pi-web-tools"],
      "tools": ["websearch", "webfetch"]
    }
  },
  "longRunningReminderMinutes": 10
}
```

Choose a model and thinking level available in your Pi registry. The orchestrator sees alias and capability names and descriptions, not the underlying model IDs or package sources. Unknown models and unsupported thinking levels omit only the affected alias with a warning. A missing or malformed file, or no valid aliases, makes the tool unavailable. Settings are user-wide and loaded at startup/reload, not between jobs. The tool is not offered with `--no-session` or in workers.

Capabilities are optional. `web` is just an example. Use the exact sources of packages already installed and enabled in Pi. A worker loads the enabled extension entries from the requested sources, but exposes only the named tools. Missing required packages or tools fail that job before the task is sent; the worker does not install packages or substitute another model or thinking level.

## Delegate a job

```json
{
  "action": "start",
  "jobs": [
    {
      "name": "Review parser tests",
      "task": "Inspect the current coverage and update the test notes.",
      "context": "fresh",
      "model": "quick",
      "access": {
        "read": ["src/parser/**", "test/**", "docs/test-notes.md"],
        "write": ["docs/test-notes.md"]
      }
    }
  ]
}
```

Use `jobs` even for one worker. Every job requires `name`, `task`, `context`, `model`, and `access`. The choices are independent:

- `context: "fresh"` starts without the parent's conversation. `context: "inherit"` forks it from before the delegation call. Both keep regular project instructions and skills.
- `model` must be a configured alias. There is no parent-model inheritance or fallback.
- `access` must be a nonempty object with `read`, `write`, and/or `enable`, or `"inherit"`. An object loads the six baseline tools. `read` filters `read` and `grep`; `write` filters `edit` and `write`. An edit does not need a read grant. Omitting a list grants no paths for those operations. `find` and `ls` can still list paths. `enable`, for example `["web"]`, adds configured tools without granting file reads or writes.
- `access: "inherit"` uses the parent's active tools that are available in the worker, excluding `subagent`. It does not add baseline tools or apply job-level globs. An active codemode tool does not make MCP tools that are only callable through it active; those MCP tools are not inherited. Tools unavailable in the worker are omitted. If Pi reports an inherited extension entry failed to load, the worker can restart without that optional entry before it receives the task; the model and thinking level do not change.

File grants use Picomatch. Use `package.json` for one file or `src/**` for everything below `src/`. Relative patterns start at the worker's working directory; absolute paths are allowed. An unescaped leading `!` excludes matches: `["src/**", "!src/generated/**"]` allows `src/` except `src/generated/`. Each supplied list needs a positive pattern; exclusions win regardless of order. Escape glob characters that are literal filename characters, including a literal leading `!`. Both requested and resolved paths must pass, and a `grep` search glob can only narrow the search. These rules govern the baseline file tools, not the operating system or arbitrary extension code.

## Track and collect

| Action | Arguments | Result |
| --- | --- | --- |
| `start` | `jobs` | Accepted IDs in input order |
| `status` | none | Capacity, active workers, and unread result summaries |
| `result` | `jobId` | Saved outcome and answer; marks the result read |
| `cancel` | `jobId` | Requests cancellation; the slot stays occupied until the worker stops |

At most five workers can occupy slots, including those cancelling. Admission is all-or-nothing with no queue; after admission, a startup failure affects only its own job. Batch independent work and avoid overlapping edits. After starting jobs, the orchestrator can end its turn; completion notices will wake it.

Wait for the completion notice before calling `result`. Do not poll for completion or read the inbox directly. Notices contain the outcome and runtime, not the answer. They use Pi's normal follow-up queue and can wake an idle orchestrator. Escape interrupts the current orchestrator run, not its workers. A completion notice dropped by Escape can be sent again; a delivered notice is not replayed. The inbox persists independently of notices and reloads.

Pi drains the follow-up queue when the orchestrator would otherwise stop, so continued tool use can delay a notice even after its result is saved. Once a notice has waited at least 30 seconds, the extension can send a one-time steering nudge at a tool-turn boundary. The nudge is a hint, not a delivery deadline. The actual notice stays on the follow-up queue.

The widget starts with `○` for explicit access or `●` for inherited access, followed by the model alias, job name, current activity, and elapsed times. A finished row holds its final runtime until the notice appears and does not consume a slot.

Long-running workers get visible steering reminders every 10 minutes by default. Each includes elapsed time and the worker’s session path. A reminder can wake an idle orchestrator or reach a busy one after its current tool batch. These are not timeouts. Set `longRunningReminderMinutes` to change the interval, or `0` to disable reminders.

Worker transcripts are named `SUBAGENT: <name>` and can be reopened with `/resume`; reopening never reruns a task. Use `result` rather than reopening the transcript to collect the answer. Committing a branch or session change cancels outgoing workers without sending their notices into the new context. Dismissing a picker does not. Reloading or quitting also cancels outgoing workers.

## Pi 1.10 limitations

- Pi's extension API does not expose a follow-up queue-cleared event or an interruption reason that distinguishes a clear from a generic abort. Escape recovery requires observable evidence; it cannot safely replay after another extension calls the TUI abort handler or after an Escape without a live abort signal. The saved inbox result is still available.
- Pi reports factory-time registration conflicts, but its public runtime tool registry exposes only the winning registration for each name. Avoid selecting extensions that register the same tool name during startup hooks; a hidden runtime collision cannot be diagnosed reliably.
- On Linux, workers use a dedicated process session when Node supports `process.execve` and `setsid` is available. An inherited ownership marker also tracks ordinary detached commands. This is not a process sandbox: processes that deliberately detach and discard ownership evidence cannot be tracked reliably. If cleanup cannot be confirmed, observation stops with a diagnostic and the slot stays occupied.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run test:rpc
npm run test:tui
```

The RPC and TUI integration tests use disposable profiles, checkouts, and session storage, with a deterministic loopback provider and local fixture extensions. They never use a live model or your installed extensions. The TUI suite requires Python 3 and a working PTY.

To list scenarios or run just one while iterating:

```sh
npm run test:rpc -- --list
npm run test:rpc -- --scenario happy-path
npm run test:tui -- --list
npm run test:tui -- --scenario widget-escape-tree
```

Full runs stop at the first failure. The runner prints the failing condition, recent fixture and RPC or terminal activity, launch counts, and elapsed time. Set `PSS_KEEP=1` to keep the disposable files and transcripts; the runner prints their path. To check the failure path, run `FIXTURE_FAULT=wrong-start-result npm run test:rpc -- --scenario happy-path`; it should fail promptly with the unexpected fixture response.
