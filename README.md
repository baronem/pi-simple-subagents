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
  "longRunningReminderMinutes": 10,
  "maxActiveWorkers": 5
}
```

Choose a model and thinking level available in your Pi registry. The orchestrator sees alias and capability names and descriptions, not the underlying model IDs or package sources. Unknown models and unsupported thinking levels omit only the affected alias with a warning. A missing or malformed file, or no valid aliases, makes the tool unavailable. Settings are user-wide and loaded at startup/reload, not between jobs. The tool is not offered with `--no-session` or in workers.

`maxActiveWorkers` is a required positive safe integer with no default. It caps how many worker slots a session can occupy. The integration suite exercises 20 concurrent workers with a local fixture provider; practical capacity depends on the machine, provider limits, and workload. **Upgrading:** add this field to existing settings before starting Pi or running `/reload`. Use `5` to keep the previous capacity. A missing or invalid value leaves the tool unavailable.

Capabilities are optional. `web` is just an example. Use the exact sources of packages already installed and enabled in Pi. A worker loads the enabled extension entries from the requested sources, but exposes only the named tools. Missing required packages or tools fail that job before the task is sent; the worker does not install packages or substitute another model or thinking level.

### Worker extension loading

A capability may declare `tools: []` to load extensions for their hooks without granting any model tools. Selection and granting are separate: the optional `loading` field decides automatic inclusion only and never grants tools by itself, while `tools` decides object-form grants:

| `loading` value | Object-form `access` | `access: "inherit"` |
| --- | --- | --- |
| Omitted | Selected only if named in `access.enable`. | Not selected automatically. |
| `"inherit"` | Not selected automatically. An explicit `enable` still works and grants no tools. | Selected automatically. |
| `"always"` | Selected automatically; its listed tools are granted. | Selected automatically; its listed tools do not grant anything. |

`loading: "inherit"` requires `tools: []`. An object-form `enable` may name any configured capability; explicit names keep their order and automatic names are appended in catalog order, deduplicated by capability name. Conversation `context` (`fresh`/`inherit`) has no effect on this selection.

For example, a hook-only capability (replace the sample source with the exact installed source):

```json
{
  "worker-hooks": {
    "description": "Run session hooks in workers without granting tools.",
    "packages": ["git:github.com/example/pi-worker-hooks"],
    "tools": [],
    "loading": "always"
  }
}
```

Use `"inherit"` instead if only inherited-access workers should load it automatically, and omit `loading` if it should run only when requested with `enable`.

This is worker loading policy, not detection of everything the parent loaded. Pi's normal extension API does not expose the list of extensions the parent actually loaded, and this extension does not discover it. For inherited tools it continues to use the parent's active tool names and their source paths. An automatic capability can load an entry that is enabled in Pi but that the parent skipped for that launch; it cannot make a disabled package entry eligible. If no enabled extension entries exist for an exact selected source, the job fails and names that source — the worker does not install the package, enable a disabled entry, or quietly skip it.

Loading decides which entries run, not permissions. An object-form job grants only the guarded baseline tools and the tools listed by its selected capabilities. An inherited-access job grants only the parent's active, reproducible tools (excluding `subagent`); automatic capabilities add entries, not tool grants — so an `"always"` capability that lists a tool makes it available in object-form access but does not add it to inherited access when it is absent from the parent's active set, and loading a codemode/MCP extension does not by itself make its tools available. Loading an extension runs its code in the worker, including for `tools: []` capabilities: an allowlist is not a sandbox, so only select packages you trust.

Each distinct entry — a canonical file path, or a `builtin:<name>` ID — loads once, even if selected through several routes; a package with several entry files loads each distinct file. Before the task is sent, the worker checks each loaded entry's own tool registrations, including registrations made during awaited startup hooks up to readiness. If the same tool name comes from two or more distinct entries, startup fails: the job is not retried and the provider receives no task, and the inbox diagnostic names the tool and all conflicting entries. This applies even when the colliding name is not granted to the worker; re-registering a name within a single entry is not a collision, and core Pi tools are not counted as an entry. Likewise, a selected entry that fails to load — whether from a capability or found through a parent tool — fails the job without prompting or retrying without it. That replaces the earlier inherited-access behavior that could restart without a failed entry. An individual inherited tool that cannot be represented, or is absent after a successful startup, can still be omitted and reported as unavailable; that is distinct from a selected entry failing to load, a missing package, and a collision.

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
- `access: "inherit"` uses the parent's active tools that are available in the worker, excluding `subagent`. It does not add baseline tools or apply job-level globs. An active codemode tool does not make MCP tools that are only callable through it active; those MCP tools are not inherited. Automatic capabilities (see above) add extension entries, not tool grants. Individual inherited tools that are unavailable after a successful startup are omitted and reported as unavailable. But if a selected extension entry fails to load, or two distinct entries register the same tool name, the job fails before the task is sent — it does not retry without that entry. The model and thinking level never change.

File grants use Picomatch. Use `package.json` for one file or `src/**` for everything below `src/`. Relative patterns start at the worker's working directory; absolute paths are allowed. An unescaped leading `!` excludes matches: `["src/**", "!src/generated/**"]` allows `src/` except `src/generated/`. Each supplied list needs a positive pattern; exclusions win regardless of order. Escape glob characters that are literal filename characters, including a literal leading `!`. Both requested and resolved paths must pass, and a `grep` search glob can only narrow the search. These rules govern the baseline file tools, not the operating system or arbitrary extension code.

## Track and collect

| Action | Arguments | Result |
| --- | --- | --- |
| `start` | `jobs` | Accepted IDs in input order |
| `status` | none | Capacity, active workers, and unread result summaries |
| `result` | `jobId` | Saved outcome and answer; marks the result read |
| `cancel` | `jobId` | Requests cancellation; the slot stays occupied until the worker stops |

At most `maxActiveWorkers` workers can occupy slots in a session at once. Scheduled, starting, running, and cancelling workers all hold a slot — cancelling workers keep theirs until cleanup is confirmed, so a worker whose cleanup cannot be confirmed stays counted. A finished worker whose completion notice has not appeared yet no longer occupies a slot, and neither do saved-but-unread results. Admission is all-or-nothing with no queue; after admission, a startup failure affects only its own job. An admitted batch reserves all its slots immediately and returns the accepted IDs in the same `start` payload. Within that batch, the first worker launches immediately and subsequent launches are scheduled 500 ms apart; this spacing applies only within the batch, not across calls, and does not throttle provider requests. A scheduled job still occupies its slot, remains cancellable, and its admission-based elapsed time includes the wait. Batch independent work and avoid overlapping edits. After starting jobs, the orchestrator can end its turn; completion notices will wake it.

Do not call `result` until after the subagent’s completion notification arrives. Do not poll for completion, use `status` to check for finished work, or read the inbox directly. Notices contain the outcome and runtime, not the answer. They use Pi's normal follow-up queue and can wake an idle orchestrator. Escape interrupts the current orchestrator run, not its workers. A completion notice dropped by Escape can be sent again; a delivered notice is not replayed. The inbox persists independently of notices and reloads.

Pi drains the follow-up queue when the orchestrator would otherwise stop, so continued tool use can delay a notice even after its result is saved. Once a notice has waited at least 30 seconds, the extension can send a one-time steering nudge at a tool-turn boundary. The nudge is a hint, not a delivery deadline. The actual notice stays on the follow-up queue.

The widget sits below the editor and never exceeds six physical lines, however many workers are running. Worker rows start with `○` for explicit access or `●` for inherited access, followed by the model alias, job name, current activity, and elapsed times. Before a spaced launch begins, the job's activity phase is `scheduled` in both `status` and the widget; it then becomes `starting`.

Active workers get up to five lines, oldest admission first: with five or fewer, every worker has its own line; with more, the four oldest lines are shown and the fifth reads `↳ N more active (4/T shown)`, where `T` is the active count and `N = T − 4`. (Order here is admission order, not elapsed time or recent activity, so the visible set stays stable as workers change state.) A separate final line tracks completion notices, oldest pending first: no notices means no line, exactly one shows the worker's normal gray `finished` row with its final runtime, and two or more collapse to one gray line, `↳ N finished · notices pending`. This line can appear on its own when there are no active workers. A worker only reaches that line once its result has been persisted and its notice is pending — so there can be a brief moment after its active row disappears before the gray line appears — and it does not consume a slot while waiting. `status` always lists every active worker, including ones the widget summarises. Long lines are truncated to the terminal width rather than wrapped, which is what keeps the widget at six physical lines on narrow terminals.

Notice delivery and reading the answer are separate events. A pending-notice line clears when that completion notice actually appears in the conversation, whether or not anyone has called `result` yet; the saved answer can stay unread in the inbox after its widget line is gone, and calling `result` neither delivers nor acknowledges a notice.

Long-running workers get visible steering reminders every 10 minutes by default. Each includes elapsed time and the worker’s session path. A reminder can wake an idle orchestrator or reach a busy one after its current tool batch. These are not timeouts. Set `longRunningReminderMinutes` to change the interval, or `0` to disable reminders.

Worker transcripts are named `SUBAGENT: <name>` and can be reopened with `/resume`; reopening never reruns a task. Use `result` rather than reopening the transcript to collect the answer. Committing a branch or session change cancels outgoing workers without sending their notices into the new context. Dismissing a picker does not. Reloading or quitting also cancels outgoing workers.

## Pi 1.10 limitations

- Pi's extension API does not expose a follow-up queue-cleared event or an interruption reason that distinguishes a clear from a generic abort. Escape recovery requires observable evidence; it cannot safely replay after another extension calls the TUI abort handler or after an Escape without a live abort signal. The saved inbox result is still available.
- Tool-collision checking is a startup check over each loaded extension's own registrations, through worker readiness including awaited startup hooks. It does not poll for, or promise to detect, arbitrary registrations after readiness; the ongoing tool and provider guards still apply.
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
npm run test:rpc -- --scenario twenty-worker-capacity
npm run test:rpc -- --jobs 2
npm run test:tui -- --list
npm run test:tui -- --scenario widget-escape-tree
npm run test:tui -- --scenario widget-overflow
```

Serial RPC remains the default; `--jobs 2` runs two whole isolated RPC scenarios at a time, starts no further scenarios after a failure, and lets in-flight cleanup finish.

Full runs stop at the first failure. The runner prints the failing condition, recent fixture and RPC or terminal activity, launch counts, and elapsed time. Set `PSS_KEEP=1` to keep the disposable files and transcripts; the runner prints their path. To check the failure path, run `FIXTURE_FAULT=wrong-start-result npm run test:rpc -- --scenario happy-path`; it should fail promptly with the unexpected fixture response.
