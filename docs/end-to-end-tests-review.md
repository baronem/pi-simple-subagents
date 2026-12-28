# End-to-end test reduction: implementation review

## Coverage changes

- **Merged in RPC:** `happy-path` covers structured `start` plus guidance, the actual worker model/thinking/tool set, named session lineage, and notice/result delivery. `guarded-dispatch` covers selected installed tools (including registration during `resources_discover`), an exclusion, and a write-only edit. `inherited-access` covers pre-call history, exact active tools, unavailable inherited entries, one file-backed tool and codemode, and the distinction between indirect MCP access in the primary and inherited active tools.
- **Kept in real Pi:** `startup-rejection` has independent model and required-tool failures before provider dispatch. `session-switch` proves a committed switch cancels a held worker, persists the outgoing result, and does not wake the new context. `detached-cleanup` proves a detached, TERM-resistant child is gone before the worker startup failure is published. Fake supervisor handles do not replace these process assertions.
- **Moved to unit tests:** guarded wrapper registration, file creation and alternate filename checks; registration without a saved session; structured replies and errors; and the gated inbox-publication/session-switch race. Detailed validation, globs, lineage, capacity, and indeterminate-cleanup state were already covered in-process.
- **Deleted outright:** repeated direct scout/write, mode and batch permutations, real capacity saturation, the non-asserting tool-collision test, and equivalent cancel/crash variants. The TUI retains widget/Escape, one `/tree` path, and one catalog update/removal; it no longer launches Pi for cold reopen or repeats picker assertions through `/resume` and `/fork`. It does not retest every provider, picker, or startup-hook variation.

## Verification

| Integration run | Before: Pi launches (source estimate) | After: Pi launches (measured) | Wall time, including npm |
| --- | ---: | ---: | ---: |
| Full RPC | 65–70 | 14 | 12.81 s |
| Full TUI | 7 (2 primaries, 5 workers) | 4 (2 primaries, 2 workers) | 6.05 s |
| RPC `happy-path` only | — | 2 | 2.65 s |
| TUI `widget-escape-tree` only | — | 3 | 4.73 s |

The original TUI source contained about 29 s of fixed waits and drains; the replacement synchronizes on terminal output, readiness records, and the case's inbox. No pre-refactor wall-time baseline was run.

`npm run typecheck`, all 76 unit tests, and one bounded full run of each integration suite passed. Injected wrong `start` results failed promptly in both runners with the actual response. Interrupted runs cleaned up their workers, holds, and primary (and the TUI fixture process) without stopping an unrelated hold. These checks used disposable profiles and the loopback fixture provider only.
