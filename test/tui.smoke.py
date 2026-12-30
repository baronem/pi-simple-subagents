#!/usr/bin/env python3
"""Isolated TUI integration checks for pi-simple-subagents.

Drives the installed Pi TUI in a PTY against the deterministic loopback
fixture provider with disposable HOME/agent/session/checkout directories and
a local scripted provider. No live profile or provider is used.

Scenarios:
  widget-escape-tree  one live worker widget row, Escape recovery of a queued
                      completion while a busy parent is interrupted, and one
                      /tree dismissal + committed silent cancellation.
  widget-overflow     more than five active workers summarised oldest-first
                      in the widget, multiple pending completion notices
                      summarised on the separate gray line, and a narrow
                      terminal redraw.
  reload-catalog      one visible catalog update after /reload and one removal
                      case when no configured model alias remains valid.

Run all scenarios:       npm run test:tui
Run one named scenario:  python3 test/tui.smoke.py --scenario reload-catalog
List scenarios:          python3 test/tui.smoke.py --list
Continue after failure:  python3 test/tui.smoke.py --continue
Set PSS_KEEP=1 to keep temp dirs; temp dirs are also kept on failure.
"""
import argparse
import fcntl
import json
from collections import Counter
import os
import pty
import re
import secrets
import select
import shlex
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
import traceback
from pathlib import Path
from terminal_screen import TerminalScreen

ROOT = Path(__file__).resolve().parent.parent
EXTENSION = ROOT / "index.ts"
# Derive the expected SDK worker from the extension under test, not ROOT, so
# an installed-copy checkout expects its own sibling worker entry.
SDK_WORKER = EXTENSION.parent / "src" / "worker-sdk.mjs"
SERVE_FIXTURE = ROOT / "test" / "fixtures" / "serve-fixture.mts"
HOLD_HELPER = ROOT / "test" / "fixtures" / "hold.mjs"
OWNED_HELPER = ROOT / "test" / "fixtures" / "owned-processes.mjs"
LAUNCH_LOG_HELPER = ROOT / "test" / "fixtures" / "pi-launch-log.cjs"
PI_DIST = ROOT / "node_modules" / "@earendil-works" / "pi-coding-agent" / "dist"
PRIMARY_CLI_PATHS = {(PI_DIST / "cli.js").resolve(), (PI_DIST / "bundle" / "cli.js").resolve()}
OWNER_ENV = "SIMPLE_SUBAGENT_TEST_OWNER"

SCENARIO_TIMEOUT_SECONDS = 35.0
CLEANUP_GRACE_MS = 1500
CLEANUP_KILL_MS = 1500
CLEANUP_TIMEOUT_SECONDS = 8.0
HOLD_TTL_MS = str(int((SCENARIO_TIMEOUT_SECONDS + 15) * 1000))
POLL_SECONDS = 0.04
interrupted = None

ANSI_CSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
ANSI_OSC = re.compile(r"\x1b\][^\x07]*(?:\x07|\x1b\\)")
ANSI_APC = re.compile(r"\x1b_[^\x1b]*(?:\x1b\\)")
WIDGET_ROW_RE = re.compile(
    r"^ (?:[●○] \[quick\]|↳ (?:\d+ more active \(\d+/\d+ shown\)|\d+ finished · notices pending))"
)
GRAY_RGB = (80, 87, 91)


class HarnessError(Exception):
    pass


class CheckFailure(HarnessError):
    pass


class FixtureError(HarnessError):
    pass


class ScenarioTimeout(HarnessError):
    pass


def strip_ansi(data: bytes) -> str:
    text = data.decode("utf-8", "ignore")
    text = ANSI_CSI.sub("", text)
    text = ANSI_OSC.sub("", text)
    text = ANSI_APC.sub("", text)
    return text.replace("\r", "\n")


def excerpt(text: str, limit: int = 1400) -> str:
    value = text.strip()
    if len(value) <= limit:
        return value
    return "…" + value[-limit:]


def read_proc_stat(pid: int):
    try:
        text = Path(f"/proc/{pid}/stat").read_text()
    except OSError:
        return None
    close = text.rfind(")")
    if close < 0:
        return None
    fields = text[close + 2 :].split()
    if len(fields) < 20:
        return None
    try:
        ppid = int(fields[1])
    except ValueError:
        return None
    return {"state": fields[0], "ppid": ppid, "starttime": fields[19]}


def identity_alive(identity) -> bool:
    if not identity:
        return False
    pid, start_time = identity
    stat = read_proc_stat(pid)
    return stat is not None and stat["state"] not in ("Z", "X", "x") and stat["starttime"] == start_time


def read_identity_file(path: Path):
    try:
        text = path.read_text()
    except FileNotFoundError:
        return None
    except OSError as error:
        raise HarnessError(f"could not read hold readiness {path}: {error}") from error
    try:
        data = json.loads(text)
    except json.JSONDecodeError as error:
        raise HarnessError(f"malformed hold readiness {path}: {error}; content: {excerpt(text, 300)}") from error
    if not isinstance(data, dict):
        raise HarnessError(f"malformed hold readiness {path}: expected an object, got {excerpt(text, 300)}")
    pid = data.get("pid")
    start_time = data.get("startTime")
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
        raise HarnessError(f"malformed hold readiness {path}: invalid pid in {excerpt(text, 300)}")
    if not isinstance(start_time, str) or not start_time:
        raise HarnessError(f"malformed hold readiness {path}: invalid startTime in {excerpt(text, 300)}")
    return (pid, start_time)


class Scenario:
    def __init__(self, name: str, description: str):
        self.name = name
        self.description = description
        self.started = time.monotonic()
        self.deadline = self.started + SCENARIO_TIMEOUT_SECONDS
        self.tmp = Path(tempfile.mkdtemp(prefix=f"pss-tui-{name}-"))
        self.token = f"pss-tui-{os.getpid()}-{name}-{secrets.token_hex(8)}"
        self.home = self.tmp / "home"
        self.agent = self.tmp / "agent"
        self.sessions = self.tmp / "sessions"
        self.cwd = self.tmp / "checkout"
        self.port_file = self.tmp / "fixture-port.txt"
        self.error_file = self.tmp / "fixture-error.txt"
        self.server_log = self.tmp / "fixture-server.log"
        self.config = self.agent / "pi-simple-subagents" / "settings.json"
        self.launch_log = self.tmp / "pi-launches.jsonl"
        self.primary_cli_path = None
        self.server = None
        self.primary = None
        self.fd = None
        self.view = TerminalScreen(40, 140)
        self.output = bytearray()
        self.primary_exit_expected = False
        self.pty_eof = False
        self.cleanup_started = False
        self.session_ids = []
        self.checks = 0

    # ----- assertions and process/file inspection -------------------------

    def check(self, name: str, condition, detail=""):
        self.checks += 1
        if condition:
            print(f"  ok - {name}", flush=True)
            return
        message = f"{name} :: {detail}" if detail != "" else name
        print(f"  FAIL - {message}", flush=True)
        raise CheckFailure(message)

    def child_env(self, extra=None):
        env = os.environ.copy()
        # Tests may themselves run inside a pi-simple-subagents worker; never
        # leak that parent harness manifest into the disposable test profile.
        for key in (
            "PI_SIMPLE_SUBAGENTS_WORKER", "PI_SIMPLE_SUBAGENTS_OWNER", "PI_SIMPLE_SUBAGENTS_CLI",
            "PSS_TEST_INBOX_GATE_DIR", "PSS_TEST_MARKER_DIR", "NODE_OPTIONS",
        ):
            env.pop(key, None)
        env.update(
            {
                "HOME": str(self.home),
                "XDG_CONFIG_HOME": str(self.home / ".config"),
                "XDG_DATA_HOME": str(self.home / ".local" / "share"),
                "XDG_CACHE_HOME": str(self.home / ".cache"),
                "FIXTURE_SCENARIO": self.name,
                "FIXTURE_ERROR_FILE": str(self.error_file),
                OWNER_ENV: self.token,
                "SIMPLE_SUBAGENT_HOLD_TTL_MS": HOLD_TTL_MS,
            }
        )
        if extra:
            env.update(extra)
        return env

    def setup_profile(self):
        for path in (
            self.home,
            self.agent / "pi-simple-subagents",
            self.sessions,
            self.cwd / ".agents" / "skills" / "fixture-skill",
        ):
            path.mkdir(parents=True, exist_ok=True)
        (self.cwd / "fixture.txt").write_text("alpha fixture\n")
        (self.cwd / "AGENTS.md").write_text("# Fixture\nAGENTSMARKER\n")
        (self.cwd / ".agents" / "skills" / "fixture-skill" / "SKILL.md").write_text(
            "---\nname: fixture-skill\ndescription: Fixture skill.\n---\n\n# Fixture skill\n"
        )

    def write_subagent_settings(self, settings):
        text = settings if isinstance(settings, str) else json.dumps(settings)
        self.config.write_text(text)

    def write_profile_config(self, port: str):
        (self.agent / "models.json").write_text(
            json.dumps(
                {
                    "providers": {
                        "fixture": {
                            "baseUrl": f"http://127.0.0.1:{port}/v1",
                            "apiKey": "fixture-key",
                            "api": "openai-completions",
                            "models": [
                                {
                                    "id": "fixture-model",
                                    "name": "Fixture",
                                    "reasoning": True,
                                    "contextWindow": 128000,
                                    "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
                                }
                            ],
                        }
                    }
                }
            )
        )
        (self.agent / "settings.json").write_text(
            json.dumps({"defaultProvider": "fixture", "defaultModelId": "fixture-model"})
        )
        self.write_subagent_settings(
            {
                "models": {
                    "quick": {
                        "model": "fixture/fixture-model",
                        "thinking": "low",
                        "description": "Fixture worker",
                    }
                },
                "longRunningReminderMinutes": 0,
                "maxActiveWorkers": 5,
            }
        )

    def start_fixture(self):
        self.error_file.unlink(missing_ok=True)
        self.port_file.unlink(missing_ok=True)
        log = open(self.server_log, "wb")
        try:
            self.server = subprocess.Popen(
                ["node", "--import", "tsx", str(SERVE_FIXTURE), str(self.port_file)],
                cwd=ROOT,
                env=self.child_env(),
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
            )
        finally:
            log.close()

        # The server atomically publishes its port only once it is listening.
        self.wait_until("fixture provider readiness", self.port_file.is_file)
        port = self.port_file.read_text().strip()
        if not port.isdigit() or not 0 < int(port) < 65536:
            raise HarnessError(f"invalid fixture port: {port!r}")
        self.write_profile_config(port)

    def launch_primary(self, session_id: str):
        self.session_ids.append(session_id)
        cli = next((p for p in (PI_DIST / "cli.js", PI_DIST / "bundle" / "cli.js") if p.is_file()), None)
        if cli is None:
            raise HarnessError("could not resolve the installed Pi CLI; run npm ci")
        self.primary_cli_path = cli.resolve()
        self.fd, slave_fd = pty.openpty()
        try:
            fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 140, 0, 0))
            env = self.child_env({
                "TERM": "xterm-256color", "NODE_OPTIONS": f"--require={json.dumps(str(LAUNCH_LOG_HELPER))}",
                "PSS_TEST_PI_CLI": str(cli), "PSS_TEST_SDK_WORKER": str(SDK_WORKER),
                "PSS_TEST_LAUNCH_LOG": str(self.launch_log),
            })
            self.primary = subprocess.Popen(
                ["node", str(cli), "--agent-dir", str(self.agent), "--session-dir", str(self.sessions),
                 "--session-id", session_id, "--provider", "fixture", "--model", "fixture-model",
                 "--approve", "--offline", "--thinking", "low", "-e", str(EXTENSION)],
                cwd=self.cwd, env=env, stdin=slave_fd, stdout=slave_fd, stderr=slave_fd,
            )
        finally:
            os.close(slave_fd)
        self.wait_until(
            "TUI startup",
            lambda: "escape interrupt" in self.screen_since(0) and "/ commands" in self.screen_since(0),
        )

    def quit_primary(self):
        if self.primary is None:
            raise HarnessError("no primary Pi process to quit")
        self.primary_exit_expected = True
        self.submit("/quit")
        self.wait_until("Pi exit after /quit", lambda: self.primary.poll() is not None)
        # Drain any final output and close the PTY once the process has exited.
        self.drain_once(0.0)
        if self.fd is not None:
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = None
        self.check("Pi exits on /quit", self.primary.returncode == 0, f"exit code {self.primary.returncode}")

    # ----- fixture / process health and terminal I/O ----------------------

    def check_fixture_error(self):
        try:
            text = self.error_file.read_text()
        except FileNotFoundError:
            return
        except OSError as error:
            raise HarnessError(f"could not read fixture error file {self.error_file}: {error}") from error
        text = text.strip()
        if text:
            raise FixtureError(
                f"fixture provider reported an error in scenario {self.name}: {excerpt(text, 1800)}"
            )

    def log_tail(self, limit=800):
        try:
            return excerpt(self.server_log.read_text(errors="replace"), limit)
        except OSError:
            return ""

    def terminal_tail(self, limit=1600):
        if not self.output:
            return ""
        return excerpt(strip_ansi(bytes(self.output[-32768:])), limit)

    def check_processes(self, label: str):
        if self.cleanup_started:
            return
        if interrupted:
            raise HarnessError(f"interrupted by {interrupted} while waiting for {label}")
        if self.server is not None and self.server.poll() is not None:
            raise HarnessError(
                f"fixture server exited unexpectedly with code {self.server.returncode} "
                f"while waiting for {label}; fixture log tail: {self.log_tail()}"
            )
        if self.primary is not None and not self.primary_exit_expected and self.primary.poll() is not None:
            raise HarnessError(
                f"primary Pi exited unexpectedly with code {self.primary.returncode} "
                f"while waiting for {label}; terminal tail: {self.terminal_tail()}"
            )

    def drain_once(self, timeout=POLL_SECONDS):
        if self.fd is None:
            if timeout > 0:
                time.sleep(min(timeout, POLL_SECONDS))
            return
        try:
            ready, _, _ = select.select([self.fd], [], [], timeout)
        except (OSError, ValueError):
            self.pty_eof = True
            return
        if not ready:
            return
        while True:
            try:
                chunk = os.read(self.fd, 65536)
            except OSError:
                self.pty_eof = True
                break
            if not chunk:
                self.pty_eof = True
                break
            self.output.extend(chunk)
            self.view.feed(chunk)
            try:
                more, _, _ = select.select([self.fd], [], [], 0)
            except (OSError, ValueError):
                break
            if not more:
                break

    def _poll(self, label: str, predicate, deadline: float) -> bool:
        while True:
            self.drain_once(POLL_SECONDS)
            self.check_fixture_error()
            self.check_processes(label)
            if predicate():
                return True
            now = time.monotonic()
            if now >= deadline:
                return False
            # Avoid a long sleep; drain_once already waited briefly for PTY data.

    def wait_until(self, label: str, predicate):
        if not self._poll(label, predicate, self.deadline):
            raise ScenarioTimeout(f"timed out waiting for {label}")
        return True

    def wait_screen(self, needle: str, mark: int, label: str):
        return self.wait_until(label, lambda: needle in self.screen_since(mark))

    def wait_screen_regex(self, pattern: re.Pattern, mark: int, label: str):
        return self.wait_until(label, lambda: pattern.search(self.screen_since(mark)) is not None)

    def screen_since(self, mark: int = 0) -> str:
        return strip_ansi(bytes(self.output[mark:]))

    def current_lines(self):
        return [line.rstrip() for line in self.view.lines()]

    def current_screen_text(self) -> str:
        return "\n".join(self.current_lines())

    def current_widget_rows(self):
        # PTY reads can split a synchronized redraw. Never match a test
        # predicate against the temporary grid after erasing but before repainting.
        if not self.view.frame_complete:
            return []
        return [
            (index, line.rstrip())
            for index, line in enumerate(self.view.lines())
            if WIDGET_ROW_RE.match(line.rstrip())
        ]

    def set_terminal_size(self, rows: int, cols: int):
        if self.fd is None:
            raise HarnessError("PTY is not open")
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        self.view.resize(rows, cols)
        # The PTY slave is not the child's controlling terminal, so resizing
        # it does not deliver SIGWINCH; notify Pi explicitly.
        if self.primary is not None and self.primary.poll() is None:
            os.kill(self.primary.pid, signal.SIGWINCH)

    def write_input(self, data):
        if isinstance(data, str):
            data = data.encode()
        if self.fd is None:
            raise HarnessError("PTY is not open")
        try:
            os.write(self.fd, data)
        except OSError as error:
            raise HarnessError(f"could not write to Pi PTY: {error}") from error

    def submit(self, text: str):
        if not text:
            raise HarnessError("cannot submit an empty prompt")
        self.check_fixture_error()
        self.check_processes(f"typing {text[:40]!r}")
        mark = len(self.output)
        self.write_input(text)
        needle = text[: min(len(text), 20)]
        self.wait_until(
            f"editor echo of {text[:40]!r}",
            lambda: needle in self.screen_since(mark),
        )
        self.write_input("\r")

    # ----- launch accounting -------------------------------------------------

    def launch_records(self):
        try:
            text = self.launch_log.read_text()
        except FileNotFoundError:
            return []
        except OSError as error:
            raise HarnessError(f"could not read Pi launch log {self.launch_log}: {error}") from error
        # Preserve every record in file order: collapsing by (pid, startTime,
        # worker) would hide duplicate launches that the counts must expose.
        records = []
        expected_worker = SDK_WORKER.resolve()
        primary_paths = set(PRIMARY_CLI_PATHS)
        if getattr(self, "primary_cli_path", None) is not None:
            primary_paths.add(self.primary_cli_path)
        for line in text.splitlines():
            if not line.strip():
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError as error:
                raise HarnessError(
                    f"corrupt Pi launch log {self.launch_log}: {error}; content: {excerpt(text, 400)}"
                ) from error
            pid = record.get("pid") if isinstance(record, dict) else None
            start_time = record.get("startTime") if isinstance(record, dict) else None
            worker = record.get("worker") if isinstance(record, dict) else None
            entry = record.get("entry") if isinstance(record, dict) else None
            entry_path = Path(entry).resolve() if isinstance(entry, str) and entry else None
            is_worker_identity = worker is True and entry_path == expected_worker
            is_primary_identity = worker is False and entry_path in primary_paths
            if (
                isinstance(pid, bool)
                or not isinstance(pid, int)
                or pid <= 0
                or not isinstance(start_time, str)
                or not start_time
                or not isinstance(worker, bool)
                or not (is_worker_identity or is_primary_identity)
            ):
                raise HarnessError(
                    f"corrupt Pi launch log {self.launch_log}: invalid entry {excerpt(line, 240)}"
                )
            records.append(
                {"pid": pid, "startTime": start_time, "worker": worker, "entry": str(entry_path)}
            )
        return records

    def launch_counts(self):
        records = self.launch_records()
        workers = sum(1 for record in records if record["worker"])
        primary = len(records) - workers
        return len(records), primary, workers

    # ----- session and inbox state ----------------------------------------

    def session_files(self, session_id=None):
        files = sorted(self.sessions.rglob("*.jsonl"))
        if session_id is not None:
            files = [path for path in files if path.name.endswith(f"_{session_id}.jsonl")]
        return files

    def session_texts(self, session_id=None):
        texts = []
        for path in self.session_files(session_id):
            try:
                texts.append(path.read_text(errors="replace"))
            except FileNotFoundError:
                continue
            except OSError as error:
                raise HarnessError(f"could not read session file {path}: {error}") from error
        return texts

    def notice_count(self):
        return sum(text.count('"customType":"pi-simple-subagents"') for text in self.session_texts())

    def completion_notice_job_ids(self, session_id=None):
        job_ids = []
        for text in self.session_texts(session_id):
            for line in text.splitlines():
                if not line.strip():
                    continue
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError as error:
                    raise HarnessError(f"corrupt session message: {error}; content: {excerpt(line, 300)}") from error
                if not isinstance(entry, dict):
                    continue
                if entry.get("type") != "custom_message" or entry.get("customType") != "pi-simple-subagents":
                    continue
                details = entry.get("details")
                if not isinstance(details, dict) or not isinstance(details.get("jobId"), str):
                    raise HarnessError(f"completion notice without a jobId: {excerpt(line, 300)}")
                job_ids.append(details["jobId"])
        return job_ids

    def inbox_for(self, session_id: str):
        path = self.agent / "pi-simple-subagents" / "inbox" / f"{session_id}.json"
        try:
            text = path.read_text()
        except FileNotFoundError:
            return {}
        except OSError as error:
            raise HarnessError(f"could not read inbox {path}: {error}") from error
        try:
            data = json.loads(text)
        except json.JSONDecodeError as error:
            raise HarnessError(f"corrupt inbox {path}: {error}; content: {excerpt(text, 400)}") from error
        if not isinstance(data, dict):
            raise HarnessError(f"corrupt inbox {path}: expected an object, got {excerpt(text, 400)}")
        for job_id, record in data.items():
            if not isinstance(record, dict) or not isinstance(record.get("outcome"), str):
                raise HarnessError(f"corrupt inbox {path}: malformed record for job {job_id}")
        return data

    def hold_identity(self, ready_path: Path):
        return read_identity_file(ready_path)

    def diagnostic(self) -> str:
        now = time.monotonic()
        lines = [
            f"scenario={self.name} elapsed={now - self.started:.2f}s remaining={max(0.0, self.deadline - now):.2f}s",
            f"temp_root={self.tmp}",
            f"primary={self.primary.poll() if self.primary is not None else 'not started'}",
            f"fixture_server={self.server.poll() if self.server is not None else 'not started'}",
        ]
        try:
            self.check_fixture_error()
        except HarnessError as error:
            lines.append(str(error))
        server_tail = self.log_tail(500)
        if server_tail:
            lines.append(f"fixture log tail: {server_tail}")
        for session_id in self.session_ids:
            try:
                records = self.inbox_for(session_id)
                outcomes = [str(record.get("outcome")) for record in records.values()]
                reads = [bool(record.get("read")) for record in records.values()]
                lines.append(
                    f"inbox[{session_id}]: records={len(records)} outcomes={outcomes} read={reads}"
                )
            except HarnessError as error:
                lines.append(f"inbox[{session_id}]: {error}")
        for path in sorted(self.tmp.glob("*-hold.json")):
            try:
                identity = read_identity_file(path)
                lines.append(f"hold[{path.name}]={identity} alive={identity_alive(identity)}")
            except HarnessError as error:
                lines.append(str(error))
        current = self.current_screen_text()
        if current:
            lines.append(f"current screen:\n{excerpt(current, 1800)}")
        tail = self.terminal_tail(1600)
        if tail:
            lines.append(f"terminal tail:\n{tail}")
        return "\n  ".join(lines)

    # ----- bounded cleanup --------------------------------------------------

    def cleanup(self):
        self.cleanup_started = True
        errors = []
        try:
            result = subprocess.run(
                [
                    "node",
                    str(OWNED_HELPER),
                    self.token,
                    "--grace-ms",
                    str(CLEANUP_GRACE_MS),
                    "--kill-ms",
                    str(CLEANUP_KILL_MS),
                    "--poll-ms",
                    "50",
                ],
                capture_output=True,
                text=True,
                timeout=CLEANUP_TIMEOUT_SECONDS,
            )
            if result.returncode != 0:
                detail = (result.stderr or result.stdout).strip()
                errors.append(
                    f"owned-process cleanup failed (exit {result.returncode}): {excerpt(detail, 1600)}"
                )
        except Exception as error:  # noqa: BLE001 - cleanup failure must be reported
            errors.append(f"owned-process cleanup could not run: {error}")

        if self.fd is not None:
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = None

        # Reap direct children even if the shared cleanup CLI failed. These are
        # tracked Popen objects owned by this harness, never arbitrary PIDs.
        for label, proc in (("primary Pi", self.primary), ("fixture server", self.server)):
            if proc is None:
                continue
            try:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=1.0)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait(timeout=2.0)
                else:
                    proc.wait(timeout=0.5)
            except Exception as error:  # noqa: BLE001
                errors.append(f"could not reap {label} pid {proc.pid}: {error}")
        return errors


# ----- scenarios ------------------------------------------------------------


def elapsed_pattern():
    return r"(?:\d+m(?:\d+s)?|\d+s)"


def run_widget_escape_tree(s: Scenario):
    session_id = "lifecycle"
    s.write_subagent_settings(
        {
            "models": {
                "quick": {
                    "model": "fixture/fixture-model",
                    "thinking": "low",
                    "description": "Fixture worker",
                }
            },
            "longRunningReminderMinutes": 0,
            "maxActiveWorkers": 5,
        }
    )
    s.launch_primary(session_id)

    # One inherited worker blocked in a real Bash tool by the shared hold helper.
    hold_path = s.tmp / "lifecycle-worker-hold.json"
    hold_command = " ".join(
        shlex.quote(part)
        for part in (shutil.which("node") or "node", str(HOLD_HELPER), str(hold_path))
    )
    hold_task = json.dumps([["bash", {"command": hold_command}]], separators=(",", ":"))
    live_mark = len(s.output)
    s.submit(f"delegate-primary type=full context=fresh task=scope-tools {hold_task} then=wait")
    elapsed = elapsed_pattern()
    live_row = re.compile(rf"● \[quick\] Fixture full · bash · {elapsed} / {elapsed}")
    live_widget_row = re.compile(rf"^ ● \[quick\] Fixture full · bash · {elapsed} / {elapsed}$")
    s.wait_screen_regex(live_row, live_mark, "live inherited worker widget row")
    s.check("widget shows inherited access marker and model placement for live worker", True)
    s.wait_until(
        "hold process readiness",
        lambda: identity_alive(s.hold_identity(hold_path)),
    )
    live_hold = s.hold_identity(hold_path)
    s.check(
        "live worker is blocked by the test-owned hold process",
        live_hold is not None and identity_alive(live_hold),
        str(live_hold),
    )

    # Short explicit-access worker finishes while the parent is busy in Bash;
    # its completion notice is queued, so the finished widget row stays visible.
    notices_before = s.notice_count()
    s.submit("delegate-primary type=scout context=fresh task=echo-tools then=escape")
    s.wait_until(
        "short worker completed record while parent is busy",
        lambda: any(
            record.get("name") == "Fixture scout" and record.get("outcome") == "completed"
            for record in s.inbox_for(session_id).values()
        ),
    )
    scout_job_ids = [
        job_id
        for job_id, record in s.inbox_for(session_id).items()
        if record.get("name") == "Fixture scout" and record.get("outcome") == "completed"
    ]
    s.check("finished scout has one persisted inbox job ID", len(scout_job_ids) == 1, str(scout_job_ids))
    expected_scout_job_id = scout_job_ids[0]
    finished = elapsed_pattern()
    finished_row = re.compile(rf"^ ○ \[quick\] Fixture scout · finished · {finished} total$")

    def live_and_finished_widget():
        rows = s.current_widget_rows()
        return (
            len(rows) == 2
            and live_widget_row.match(rows[0][1]) is not None
            and finished_row.match(rows[1][1]) is not None
        )

    s.wait_until("live and finished rows on the current terminal screen", live_and_finished_widget)
    rows = s.current_widget_rows()
    s.check(
        "widget shows explicit-access finished row on its own physical line while queued",
        len(rows) == 2 and finished_row.match(rows[1][1]) is not None,
        repr(s.current_widget_rows()),
    )
    s.check(
        "single finished row is gray on the rendered screen",
        s.view.foreground(rows[1][0], 1) == GRAY_RGB,
        f"foreground={s.view.foreground(rows[1][0], 1)!r} row={rows[1][1]!r}",
    )
    notice_baseline = Counter(s.completion_notice_job_ids(session_id))
    s.check(
        "short completion notice is still queued while parent is busy",
        s.notice_count() == notices_before and notice_baseline[expected_scout_job_id] == 0,
        f"notices {notices_before} -> {s.notice_count()}; job {expected_scout_job_id} count={notice_baseline[expected_scout_job_id]}",
    )
    s.check(
        "unrelated live worker remains blocked before Escape",
        identity_alive(live_hold),
        str(live_hold),
    )

    # Escape interrupts the busy parent, drops the queued follow-up, and the
    # extension recovers the one pending notice without cancelling the live worker.
    parent_hold_path = s.tmp / "primary-hold.json"
    s.wait_until("busy parent hold readiness", lambda: identity_alive(s.hold_identity(parent_hold_path)))
    parent_hold = s.hold_identity(parent_hold_path)
    s.write_input("\x1b")

    def notice_recovered():
        delta = Counter(s.completion_notice_job_ids(session_id)) - notice_baseline
        if delta.get(expected_scout_job_id, 0) > 1 or any(count > 1 for count in delta.values()):
            raise CheckFailure(f"Escape replayed a completion notice: {dict(delta)}")
        if delta != Counter({expected_scout_job_id: 1}):
            return False
        records = s.inbox_for(session_id).values()
        if not any(record.get("outcome") == "completed" and record.get("read") is True for record in records):
            return False
        return any("PRIMARY_RESULT:completed" in text for text in s.session_texts(session_id))

    s.wait_until("Escape recovery notice, result read, and final reply", notice_recovered)
    s.wait_until("Escape stops the busy parent hold", lambda: not identity_alive(parent_hold))
    s.check(
        "Escape recovers the scout's exact inbox job ID notice once",
        Counter(s.completion_notice_job_ids(session_id)) - notice_baseline == Counter({expected_scout_job_id: 1}),
        f"expected job {expected_scout_job_id}; got notices {s.completion_notice_job_ids(session_id)}",
    )
    s.check(
        "Escape left the unrelated live worker running",
        identity_alive(live_hold),
        str(live_hold),
    )
    s.check(
        "no cancelled record appeared during Escape recovery",
        not any(record.get("outcome") == "cancelled" for record in s.inbox_for(session_id).values()),
        str(s.inbox_for(session_id)),
    )

    # The finished row is acknowledged when the recovered notice arrives.
    # Assert against the emulated current screen, not newly emitted diff lines.
    def live_only_widget():
        rows = s.current_widget_rows()
        return len(rows) == 1 and live_widget_row.match(rows[0][1]) is not None

    s.wait_until("live-only widget on the current screen after notice acknowledgment", live_only_widget)
    current_rows = s.current_widget_rows()
    s.check(
        "finished widget row disappears from the current screen after its notice arrives",
        len(current_rows) == 1
        and live_widget_row.match(current_rows[0][1]) is not None
        and "Fixture scout · finished" not in s.current_screen_text(),
        repr(current_rows),
    )
    s.check(
        "live worker remains blocked while the UI is idle",
        identity_alive(live_hold),
        str(live_hold),
    )

    # /tree picker dismissal preserves the same live worker; reopening it proves
    # the editor accepted the slash command and the overlay closed.
    tree_mark = len(s.output)
    s.submit("/tree")
    s.wait_screen("Session Tree", tree_mark, "/tree picker opens")
    dismiss_mark = len(s.output)
    s.write_input("\x1b")
    # Closing the selector redraws the normal editor border. Waiting for that
    # redraw also gives Pi time to distinguish a lone Escape from a CSI prefix.
    s.wait_screen("─" * 8, dismiss_mark, "tree picker closes after Escape")
    reopen_mark = len(s.output)
    s.submit("/tree")
    s.wait_screen("Session Tree", reopen_mark, "/tree picker reopens after dismissal")
    s.check(
        "tree picker dismissal preserved the live worker",
        identity_alive(live_hold)
        and not any(record.get("outcome") == "cancelled" for record in s.inbox_for(session_id).values()),
        f"hold={live_hold} alive={identity_alive(live_hold)} inbox={s.inbox_for(session_id)}",
    )

    # Commit /tree to an earlier entry: same session id, silent cancellation,
    # durable unread record under the original owner, no notice.
    notices_before_tree = s.notice_count()
    tree_commit_mark = len(s.output)
    s.write_input("\x1b[5~")  # PageUp selects an earlier entry regardless of start
    s.wait_until(
        "tree selection redraw",
        lambda: re.search(r"\(\d+/\d+\)", s.screen_since(tree_commit_mark)) is not None,
    )
    after_confirm_mark = len(s.output)
    s.write_input("\r")

    def cancelled_record():
        return any(record.get("outcome") == "cancelled" for record in s.inbox_for(session_id).values())

    def summary_requested():
        return "Summarize branch" in s.screen_since(after_confirm_mark)

    s.wait_until("tree confirmation or committed cancellation", lambda: summary_requested() or cancelled_record())
    if summary_requested():
        s.write_input("\r")
    s.wait_until("silent cancellation record after tree commit", cancelled_record)
    s.wait_until(
        "live hold process exits after tree commit",
        lambda: not identity_alive(live_hold),
    )
    cancelled = [
        record for record in s.inbox_for(session_id).values() if record.get("outcome") == "cancelled"
    ]
    s.check(
        "tree commit saves one cancelled record under the original session",
        len(cancelled) == 1 and cancelled[0].get("read") is False,
        str(s.inbox_for(session_id)),
    )
    s.check(
        "tree commit reaps the blocked worker hold",
        not identity_alive(live_hold),
        str(live_hold),
    )
    s.check(
        "tree commit sends no notice",
        s.notice_count() == notices_before_tree,
        f"notices {notices_before_tree} -> {s.notice_count()}",
    )

    s.quit_primary()
    s.check(
        "no notice appears after the silent tree commit and quit",
        s.notice_count() == notices_before_tree,
        f"notices {notices_before_tree} -> {s.notice_count()}",
    )
    s.check_fixture_error()


def run_widget_overflow(s: Scenario):
    session_id = "overflow"
    s.write_subagent_settings(
        {
            "models": {
                "quick": {
                    "model": "fixture/fixture-model",
                    "thinking": "low",
                    "description": "Fixture worker",
                }
            },
            "longRunningReminderMinutes": 0,
            "maxActiveWorkers": 10,
        }
    )
    s.launch_primary(session_id)
    elapsed = elapsed_pattern()
    active_summary = "↳ 2 more active (4/6 shown)"
    pending_summary = "↳ 3 finished · notices pending"
    active_summary_row = " " + active_summary
    pending_summary_row = " " + pending_summary
    active_summary_8_row = " ↳ 4 more active (4/8 shown)"

    # Keep a4 under the formatter's 40-codepoint name cutoff but long enough
    # for the 48-column terminal render to require truncation.
    worker_types = {"a4": "a4" + "x" * 22}

    def worker_name(label: str) -> str:
        return f"Fixture {worker_types.get(label, label)}"

    def row_contiguous(rows):
        indices = [index for index, _ in rows]
        return indices == list(range(indices[0], indices[0] + len(indices))) if indices else True

    active_patterns = {
        label: re.compile(rf"^ ● \[quick\] {re.escape(worker_name(label))} · bash · {elapsed} / {elapsed}$")
        for label in ("a1", "a2", "a3", "a4")
    }

    # Six workers blocked in real Bash holds. Admissions are sequential
    # submits, so admission order is a1..a6; the widget must keep the four
    # oldest rows and summarise the rest on the fifth active line.
    holds = {}

    def launch_blocked(label: str):
        hold_path = s.tmp / f"overflow-{label}-hold.json"
        holds[label] = hold_path
        hold_command = " ".join(
            shlex.quote(part)
            for part in (shutil.which("node") or "node", str(HOLD_HELPER), str(hold_path))
        )
        hold_task = json.dumps([["bash", {"command": hold_command}]], separators=(",", ":"))
        # scopes=\"inherit\" grants the parent's bash (object access has no
        # bash tool); the distinct type= still gives each worker its name.
        type_label = worker_types.get(label, label)
        s.submit(f'delegate-primary type={type_label} context=fresh scopes="inherit" task=scope-tools {hold_task} then=wait')

    for label in ("a1", "a2", "a3", "a4", "a5"):
        launch_blocked(label)
    launch_blocked("a6")

    def six_active_widget_ready():
        rows = s.current_widget_rows()
        texts = [line for _, line in rows]
        return (
            len(rows) == 5
            and row_contiguous(rows)
            and all(active_patterns[label].match(texts[i]) is not None for i, label in enumerate(("a1", "a2", "a3", "a4")))
            and texts[4] == active_summary_row
        )

    s.wait_until(
        "six active workers blocked with four job rows and one summary on screen",
        lambda: all(identity_alive(s.hold_identity(holds[label])) for label in ("a1", "a2", "a3", "a4", "a5", "a6"))
        and six_active_widget_ready(),
    )
    rows = s.current_widget_rows()
    texts = [line for _, line in rows]
    s.check(
        "six active workers render exactly five contiguous widget rows",
        len(rows) == 5 and row_contiguous(rows),
        repr(s.current_widget_rows()),
    )
    s.check(
        "oldest four active identities appear in admission order a1, a2, a3, a4 above the overflow summary",
        all(active_patterns[label].match(texts[i]) is not None for i, label in enumerate(("a1", "a2", "a3", "a4")))
        and texts[4] == active_summary_row,
        repr(texts),
    )

    # Two more blocked workers; wait for their holds so a later release file
    # cannot be seen before the hold process starts polling for it.
    for label in ("a7", "a8"):
        launch_blocked(label)
    for label in ("a7", "a8"):
        s.wait_until(
            f"{label} hold readiness",
            lambda label=label: identity_alive(s.hold_identity(holds[label])),
        )
    s.check(
        "a7 and a8 holds are blocked before the busy-parent stage",
        all(identity_alive(s.hold_identity(holds[label])) for label in ("a7", "a8")),
    )

    # A short worker finishes while the parent is busy in its own Bash hold,
    # leaving exactly one pending notice: the single gray finished row.
    s.submit("delegate-primary type=busy1 context=fresh task=echo-tools then=escape")
    parent_hold_path = s.tmp / "primary-hold.json"
    s.wait_until(
        "busy parent hold readiness",
        lambda: identity_alive(s.hold_identity(parent_hold_path)),
    )
    parent_hold = s.hold_identity(parent_hold_path)
    s.wait_until(
        "busy1 result persisted while parent is busy",
        lambda: any(
            record.get("name") == "Fixture busy1" and record.get("outcome") == "completed"
            for record in s.inbox_for(session_id).values()
        ),
    )
    busy_finished_row = re.compile(rf"^ ○ \[quick\] Fixture busy1 · finished · {elapsed} total$")

    def single_pending_widget_ready():
        rows = s.current_widget_rows()
        texts = [line for _, line in rows]
        return (
            len(rows) == 6
            and row_contiguous(rows)
            and all(active_patterns[label].match(texts[i]) is not None for i, label in enumerate(("a1", "a2", "a3", "a4")))
            and texts[4] == active_summary_8_row
            and busy_finished_row.match(texts[5]) is not None
        )

    s.wait_until("eight active rows and one gray finished row on screen", single_pending_widget_ready)
    rows = s.current_widget_rows()
    texts = [line for _, line in rows]
    s.check(
        "eight active workers and one pending notice render exactly six contiguous widget rows",
        len(rows) == 6
        and row_contiguous(rows)
        and all(active_patterns[label].match(texts[i]) is not None for i, label in enumerate(("a1", "a2", "a3", "a4")))
        and texts[4] == active_summary_8_row
        and busy_finished_row.match(texts[5]) is not None,
        repr(texts),
    )
    s.check(
        "single pending finished row is gray on the rendered screen",
        s.view.foreground(rows[5][0], 1) == GRAY_RGB,
        f"foreground={s.view.foreground(rows[5][0], 1)!r} row={texts[5]!r}",
    )

    # Releasing a7/a8 while the parent is still busy makes three notices
    # pending at once (busy1, a7, a8) and drops the active count back to six.
    for label in ("a7", "a8"):
        Path(f"{holds[label]}.release").write_text("")

    def released_results_saved():
        records = s.inbox_for(session_id).values()
        return all(
            any(record.get("name") == f"Fixture {label}" and record.get("outcome") == "completed" for record in records)
            for label in ("a7", "a8")
        )

    s.wait_until("a7 and a8 results persisted while parent is busy", released_results_saved)

    def three_pending_widget_ready():
        rows = s.current_widget_rows()
        texts = [line for _, line in rows]
        return (
            len(rows) == 6
            and row_contiguous(rows)
            and all(active_patterns[label].match(texts[i]) is not None for i, label in enumerate(("a1", "a2", "a3", "a4")))
            and texts[4] == active_summary_row
            and texts[5] == pending_summary_row
        )

    s.wait_until("six active rows and gray multiple-notice summary on screen", three_pending_widget_ready)
    rows = s.current_widget_rows()
    texts = [line for _, line in rows]
    s.check(
        "six active workers and three pending notices render four worker rows plus two summaries",
        len(rows) == 6
        and row_contiguous(rows)
        and all(active_patterns[label].match(texts[i]) is not None for i, label in enumerate(("a1", "a2", "a3", "a4")))
        and texts[4] == active_summary_row
        and texts[5] == pending_summary_row,
        repr(texts),
    )
    s.check(
        "multiple pending notices render in gray on the final row",
        s.view.foreground(rows[5][0], 1) == GRAY_RGB,
        f"foreground={s.view.foreground(rows[5][0], 1)!r} row={texts[5]!r}",
    )
    s.check(
        "a7 and a8 holds exited after release",
        all(not identity_alive(s.hold_identity(holds[label])) for label in ("a7", "a8")),
    )

    # Narrowing the terminal forces the long a4 row to truncate. The widget
    # must remain six contiguous physical rows, with both summaries intact.
    s.set_terminal_size(40, 48)
    narrow_a4_prefix = f" ● [quick] {worker_name('a4')}"

    def narrow_widget_ready():
        rows = s.current_widget_rows()
        texts = [line for _, line in rows]
        return (
            len(rows) == 6
            and row_contiguous(rows)
            and all(active_patterns[label].match(texts[i]) is not None for i, label in enumerate(("a1", "a2", "a3")))
            and texts[3].startswith(narrow_a4_prefix)
            and texts[3].endswith("…")
            and texts[4] == active_summary_row
            and texts[5] == pending_summary_row
        )

    s.wait_until("six-row widget redrawn with truncated long row at 48 columns", narrow_widget_ready)
    rows = s.current_widget_rows()
    texts = [line for _, line in rows]
    s.check(
        "long active worker row is truncated with an ellipsis at 48 columns",
        texts[3].startswith(narrow_a4_prefix) and texts[3].endswith("…"),
        repr(texts[3]),
    )
    s.check(
        "narrow widget is exactly six contiguous physical rows with no wrapped continuation",
        len(rows) == 6
        and row_contiguous(rows)
        and all(active_patterns[label].match(texts[i]) is not None for i, label in enumerate(("a1", "a2", "a3")))
        and texts[4] == active_summary_row
        and texts[5] == pending_summary_row,
        repr(texts),
    )
    s.check(
        "both summaries stay intact on separate rows at 48 columns and pending summary stays gray",
        texts[4] == active_summary_row
        and texts[5] == pending_summary_row
        and s.view.foreground(rows[5][0], 1) == GRAY_RGB,
        f"foreground={s.view.foreground(rows[5][0], 1)!r} rows={texts!r}",
    )

    # Match recovered notices to actual inbox job IDs, not just a total count.
    inbox = s.inbox_for(session_id)
    expected_by_name = {}
    for name in ("Fixture busy1", "Fixture a7", "Fixture a8"):
        matches = [
            job_id
            for job_id, record in inbox.items()
            if record.get("name") == name and record.get("outcome") == "completed"
        ]
        s.check(f"exactly one completed inbox job ID for {name}", len(matches) == 1, str(matches))
        expected_by_name[name] = matches[0]
    expected_notice_counts = Counter(expected_by_name.values())
    s.check(
        "pending workers map to three distinct inbox job IDs",
        len(expected_notice_counts) == 3 and all(count == 1 for count in expected_notice_counts.values()),
        str(expected_by_name),
    )
    notice_baseline = Counter(s.completion_notice_job_ids(session_id))
    s.check(
        "none of the three pending inbox job IDs has a persisted notice before Escape",
        all(notice_baseline[job_id] == 0 for job_id in expected_notice_counts),
        f"expected={expected_by_name} baseline={dict(notice_baseline)}",
    )

    # Escape interrupts the busy parent and the extension recovers all three
    # pending notices; the gray completion line then clears while the six
    # blocked workers keep running.
    s.write_input("\x1b")

    def notices_recovered():
        delta = Counter(s.completion_notice_job_ids(session_id)) - notice_baseline
        if any(count > expected_notice_counts[job_id] for job_id, count in delta.items()):
            raise CheckFailure(f"Escape replayed or invented a completion notice: {dict(delta)}")
        if delta != expected_notice_counts:
            return False
        return any(
            record.get("name") == "Fixture busy1" and record.get("read") is True
            for record in s.inbox_for(session_id).values()
        )

    s.wait_until("all expected inbox job IDs recovered after Escape", notices_recovered)
    s.wait_until("Escape stops the busy parent hold", lambda: not identity_alive(parent_hold))
    delta = Counter(s.completion_notice_job_ids(session_id)) - notice_baseline
    s.check(
        "Escape recovers exactly one persisted notice for each expected worker's inbox job ID",
        delta == expected_notice_counts,
        f"expected={dict(expected_notice_counts)} actual_delta={dict(delta)} expected_by_name={expected_by_name}",
    )
    s.check(
        "blocked workers remain running after notice recovery",
        all(identity_alive(s.hold_identity(holds[label])) for label in ("a1", "a2", "a3", "a4", "a5", "a6")),
    )

    def pending_cleared_widget():
        rows = s.current_widget_rows()
        texts = [line for _, line in rows]
        return (
            len(rows) == 5
            and row_contiguous(rows)
            and all(active_patterns[label].match(texts[i]) is not None for i, label in enumerate(("a1", "a2", "a3")))
            and texts[3].startswith(narrow_a4_prefix)
            and texts[3].endswith("…")
            and texts[4] == active_summary_row
        )

    s.wait_until("pending summary removed from current screen while active rows remain", pending_cleared_widget)
    rows = s.current_widget_rows()
    texts = [line for _, line in rows]
    s.check(
        "pending-notice summary disappears from current screen after notices arrive while live rows remain",
        len(rows) == 5
        and row_contiguous(rows)
        and all(active_patterns[label].match(texts[i]) is not None for i, label in enumerate(("a1", "a2", "a3")))
        and texts[3].startswith(narrow_a4_prefix)
        and texts[3].endswith("…")
        and texts[4] == active_summary_row
        and pending_summary not in s.current_screen_text(),
        repr(texts),
    )

    s.quit_primary()
    s.wait_until(
        "blocked holds exit after quit",
        lambda: all(not identity_alive(s.hold_identity(holds[label])) for label in ("a1", "a2", "a3", "a4", "a5", "a6")),
    )
    s.check("quit cancels the summarised blocked workers", True)
    s.check_fixture_error()


def run_reload_catalog(s: Scenario):
    session_id = "reload"
    s.launch_primary(session_id)

    def catalog_probe(stage: str, expected: str):
        mark = len(s.output)
        s.submit(f"catalog-probe {stage}")
        s.wait_screen(
            f"CATALOG:{stage}:{expected}",
            mark,
            f"catalog probe {stage}",
        )

    def reload_settings(settings):
        s.write_subagent_settings(settings)
        mark = len(s.output)
        s.submit("/reload")

        def reload_ready():
            output = s.screen_since(mark)
            # Require this reload's "Reloading…" box followed by its
            # "Reloaded…" status; a redraw of a previous status is not completion.
            loading = output.rfind("Reloading keybindings")
            loaded = output.rfind("Reloaded keybindings")
            return loading >= 0 and loaded > loading

        s.wait_until("Pi reload completion", reload_ready)

    catalog_probe("initial", "true:false:false:true")
    s.check("initial catalog exposes subagent and the quick alias", True)

    updated = {
        "models": {
            "freshAlias": {
                "model": "fixture/fixture-model",
                "thinking": "low",
                "description": "New fixture alias",
            }
        },
        "capabilities": {
            "freshCapability": {
                "description": "New fixture capability",
                "packages": ["git:fixture/not-installed"],
                "tools": ["lookup"],
            }
        },
        "maxActiveWorkers": 5,
    }
    reload_settings(json.dumps(updated))
    catalog_probe("updated", "true:true:true:false")
    s.check("Pi reload updates the visible catalog aliases and capabilities", True)

    # One real removal case: settings parse, but no configured alias resolves.
    removed = {
        "models": {
            "freshAlias": {
                "model": "fixture/missing",
                "thinking": "low",
                "description": "Missing fixture model",
            }
        },
        "capabilities": updated["capabilities"],
        "maxActiveWorkers": 5,
    }
    reload_settings(json.dumps(removed))
    catalog_probe("removed", "false:false:false:false")
    s.check("Pi reload removes the subagent tool when no valid alias remains", True)

    s.quit_primary()
    s.check_fixture_error()


SCENARIOS = {
    "widget-escape-tree": (
        "live worker widget, Escape notice recovery, and /tree dismissal + silent cancellation",
        run_widget_escape_tree,
    ),
    "widget-overflow": (
        "six-plus active workers summarised oldest-first, multiple pending notices summarised gray",
        run_widget_overflow,
    ),
    "reload-catalog": (
        "/reload updates the visible subagent catalog and removes it with no valid alias",
        run_reload_catalog,
    ),
}


def parse_args(argv):
    parser = argparse.ArgumentParser(
        description="Run isolated Pi TUI scenarios for pi-simple-subagents against the loopback fixture provider."
    )
    parser.add_argument(
        "--list",
        action="store_true",
        dest="list_scenarios",
        help="list available scenario names and descriptions, then exit",
    )
    parser.add_argument(
        "--scenario",
        action="append",
        default=[],
        metavar="NAME",
        help="run a named scenario (repeatable or comma-separated)",
    )
    parser.add_argument(
        "--continue",
        action="store_true",
        dest="continue_on_failure",
        help="continue with remaining scenarios after a failure",
    )
    args = parser.parse_args(argv)
    if args.list_scenarios:
        for name, (description, _) in SCENARIOS.items():
            print(f"{name}\n  {description}")
        return args, None
    if args.scenario:
        selected = []
        for value in args.scenario:
            for part in value.split(","):
                name = part.strip()
                if not name:
                    parser.error(f"empty scenario name; available: {', '.join(SCENARIOS)}")
                selected.append(name)
        unknown = [name for name in selected if name not in SCENARIOS]
        if unknown:
            parser.error(f"unknown TUI scenario(s): {', '.join(unknown)}; available: {', '.join(SCENARIOS)}")
        selected_set = set(selected)
        requested = [name for name in SCENARIOS if name in selected_set]
    else:
        requested = list(SCENARIOS)
    if not requested:
        parser.error("scenario selection matched no scenarios")
    return args, requested


def run_scenario(name: str):
    description, fn = SCENARIOS[name]
    scenario = Scenario(name, description)
    print(f"\nTUI {name} :: {description}", flush=True)
    print(f"temp root: {scenario.tmp}", flush=True)
    error = None
    diagnostic_text = None
    cleanup_errors = []
    unexpected = False
    try:
        scenario.setup_profile()
        scenario.start_fixture()
        fn(scenario)
        scenario.check_fixture_error()
        scenario.check_processes("scenario completion")
    except Exception as exc:  # noqa: BLE001 - report scenario diagnostics
        error = exc
        unexpected = not isinstance(exc, HarnessError)
        try:
            diagnostic_text = scenario.diagnostic()
        except Exception as diag_error:  # noqa: BLE001
            diagnostic_text = f"diagnostic failed: {diag_error}"
    finally:
        try:
            cleanup_errors = scenario.cleanup()
        except Exception as exc:  # noqa: BLE001
            cleanup_errors = [f"cleanup crashed: {exc}"]

    elapsed = time.monotonic() - scenario.started
    failed = error is not None or bool(cleanup_errors)
    if error is not None:
        label = type(error).__name__
        print(f"\nFAIL [{name}] {label}: {error}", flush=True)
        if unexpected:
            print("".join(traceback.format_exception(type(error), error, error.__traceback__)), flush=True)
        print(f"state:\n  {diagnostic_text}", flush=True)
    if cleanup_errors:
        for cleanup_error in cleanup_errors:
            print(f"FAIL [{name}] cleanup: {cleanup_error}", flush=True)
        if error is None:
            print(f"state:\n  {scenario.diagnostic()}", flush=True)
    try:
        total_launches, primary_launches, worker_launches = scenario.launch_counts()
    except HarnessError as launch_error:
        cleanup_errors.append(str(launch_error))
        total_launches = primary_launches = worker_launches = 0
        failed = True
        print(f"FAIL [{name}] launch accounting: {launch_error}", flush=True)
    if failed:
        print(
            f"FAIL TUI {name} after {elapsed:.2f}s, "
            f"{scenario.checks} checks passed, {total_launches} Pi launch(es) "
            f"({primary_launches} primary, {worker_launches} worker)",
            flush=True,
        )
    else:
        print(
            f"PASS TUI {name} in {elapsed:.2f}s, "
            f"{scenario.checks} checks, {total_launches} Pi launch(es) "
            f"({primary_launches} primary, {worker_launches} worker)",
            flush=True,
        )

    keep = bool(os.environ.get("PSS_KEEP")) or failed
    if keep:
        print(f"kept temp root: {scenario.tmp}", flush=True)
    else:
        shutil.rmtree(scenario.tmp, ignore_errors=True)
    return (not failed), elapsed, total_launches


def main(argv=None):
    args, requested = parse_args(sys.argv[1:] if argv is None else argv)
    if requested is None:
        return 0
    def on_signal(signum, _frame):
        # Let an in-flight Popen return so cleanup can track the child.
        global interrupted
        interrupted = signal.Signals(signum).name

    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)
    suite_start = time.monotonic()
    passed = 0
    total_launches = 0
    ran = 0
    failed_names = []
    for name in requested:
        ran += 1
        ok, _, launches = run_scenario(name)
        total_launches += launches
        if ok:
            passed += 1
        else:
            failed_names.append(name)
            if interrupted or not args.continue_on_failure:
                break
    elapsed = time.monotonic() - suite_start
    print(
        f"\nTUI summary: {passed}/{ran} run scenario(s) passed in {elapsed:.2f}s, "
        f"{total_launches} Pi launch(es)"
        + (f"; failed: {', '.join(failed_names)}" if failed_names else ""),
        flush=True,
    )
    return 1 if failed_names else 0


if __name__ == "__main__":
    sys.exit(main())
