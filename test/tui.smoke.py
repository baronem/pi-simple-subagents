#!/usr/bin/env python3
"""Isolated TUI smoke check for pi-simple-subagents.

Drives the installed Pi TUI in a pty against the deterministic fixture
provider with disposable HOME/agent/session/checkout directories:
  1. idle completion: delegate a fast scout, notice + result arrive;
  2. the live worker appears in the status widget; picker dismissal
     (/resume, /tree) and Escape on the primary do not cancel it;
  3. committed /resume, /tree (different branch), and /fork each stop the
     live worker, save its cancelled record under the original owner, and
     wake no destination with a notice;
  4. passive reopening of the original session replays nothing and leaves
     unread records unread;
  5. /quit stops a live worker and saves its cancelled record.

Run: npm run test:tui   (set PSS_KEEP=1 to keep temp dirs; temp is also
kept on failure for inspection)
"""
import json
import os
import pty
import re
import select
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXTENSION = ROOT / "index.ts"

checks = 0
failures = 0


def check(name, condition, detail=""):
    global checks, failures
    checks += 1
    if condition:
        print(f"ok - {name}", flush=True)
    else:
        failures += 1
        print(f"FAIL - {name} :: {detail}", flush=True)


def strip_ansi(data: bytes) -> str:
    text = data.decode("utf-8", "ignore")
    text = re.sub(r"\x1b\[[0-9;?]*[A-Za-z@-~]", "", text)
    text = re.sub(r"\x1b\][^\x07]*\x07", "", text)
    return text.replace("\r", "\n")


def wait_for(predicate, label, timeout=40):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.25)
    print(f"timeout waiting for {label}", flush=True)
    return False


def sleep45_pids():
    out = subprocess.run(["ps", "-eo", "pid=,args="], capture_output=True, text=True).stdout
    pids = []
    for line in out.splitlines():
        if "sleep 45" in line:
            parts = line.strip().split(None, 1)
            if parts and parts[0].isdigit():
                pids.append(int(parts[0]))
    return pids


def main():
    tmp = Path(tempfile.mkdtemp(prefix="pss-tui-"))
    print(f"temp root: {tmp}", flush=True)
    home = tmp / "home"
    agent = tmp / "agent"
    sessions = tmp / "sessions"
    cwd = tmp / "checkout"
    (cwd / ".agents" / "skills" / "fixture-skill").mkdir(parents=True)
    home.mkdir(parents=True)
    agent.mkdir(parents=True)
    sessions.mkdir(parents=True)
    (cwd / "fixture.txt").write_text("alpha fixture\n")
    (cwd / "AGENTS.md").write_text("# Fixture\nAGENTSMARKER\n")
    (cwd / ".agents" / "skills" / "fixture-skill" / "SKILL.md").write_text(
        "---\nname: fixture-skill\ndescription: Fixture skill.\n---\n\n# Fixture skill\n"
    )

    port_file = tmp / "port.txt"
    server = subprocess.Popen(
        ["node", "--import", "tsx", str(ROOT / "test" / "fixtures" / "serve-fixture.mts"), str(port_file)],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    state = {"proc": None, "fd": None, "output": bytearray()}

    def drain(seconds=0.4):
        fd = state["fd"]
        if fd is None:
            return
        end = time.time() + seconds
        while time.time() < end:
            ready, _, _ = select.select([fd], [], [], 0.15)
            if not ready:
                continue
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            state["output"].extend(chunk)

    def send(text):
        os.write(state["fd"], text.encode())

    def screen_from(mark=0):
        return strip_ansi(bytes(state["output"][mark:]))

    def wait_screen(needle, mark, label, timeout=20):
        def found():
            drain(0.2)
            return needle in screen_from(mark)

        return wait_for(found, label, timeout)

    def launch_pi(session_id):
        import fcntl, struct, termios
        master_fd, slave_fd = pty.openpty()
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 140, 0, 0))
        env = dict(os.environ)
        env["HOME"] = str(home)
        env["TERM"] = "xterm-256color"
        proc = subprocess.Popen(
            ["pi", "--agent-dir", str(agent), "--session-dir", str(sessions),
             "--session-id", session_id, "--approve", "--offline", "--thinking", "low",
             "-e", str(EXTENSION)],
            cwd=cwd, env=env, stdin=slave_fd, stdout=slave_fd, stderr=slave_fd,
            close_fds=True,
        )
        os.close(slave_fd)
        state["proc"] = proc
        state["fd"] = master_fd
        drain(3)
        return proc

    def quit_pi():
        send("\x03")  # clear any pre-filled editor text (e.g. after /fork)
        drain(0.4)
        send("/quit")
        time.sleep(0.3)
        send("\r")

        def exited():
            drain(0.2)
            return state["proc"].poll() is not None

        return wait_for(exited, "pi exit", 25)

    def inbox_for(session_id):
        path = agent / "pi-simple-subagents" / "inbox" / f"{session_id}.json"
        try:
            return json.loads(path.read_text())
        except Exception:
            return {}

    def all_inboxes():
        merged = {}
        inbox_dir = agent / "pi-simple-subagents" / "inbox"
        if inbox_dir.exists():
            for path in inbox_dir.glob("*.json"):
                try:
                    merged.update(json.loads(path.read_text()))
                except Exception:
                    pass
        return merged

    def session_texts():
        texts = []
        for path in sorted(sessions.rglob("*.jsonl")):
            try:
                texts.append(path.read_text())
            except Exception:
                pass
        return texts

    def notice_count():
        return sum(t.count('"customType":"pi-simple-subagents"') for t in session_texts())

    def cancelled_count(session_id):
        return sum(1 for r in inbox_for(session_id).values() if r.get("outcome") == "cancelled")

    def prompt(text):
        send(text)
        time.sleep(0.3)
        send("\r")

    def sleep_running():
        drain(0.2)
        return len(sleep45_pids()) > 0

    try:
        ok_port = wait_for(lambda: port_file.exists() and port_file.read_text().strip().isdigit(), "fixture port", 20)
        check("fixture provider started", ok_port)
        if not ok_port:
            return 1
        port = port_file.read_text().strip()
        (agent / "models.json").write_text(json.dumps({
            "providers": {"fixture": {
                "baseUrl": f"http://127.0.0.1:{port}/v1",
                "apiKey": "fixture-key",
                "api": "openai-completions",
                "models": [{"id": "fixture-model", "name": "Fixture", "reasoning": True,
                            "contextWindow": 128000,
                            "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}}],
            }}
        }))
        settings = {"defaultProvider": "fixture", "defaultModelId": "fixture-model"}
        (agent / "settings.json").write_text(json.dumps(settings))
        config = agent / "pi-simple-subagents"
        config.mkdir(exist_ok=True)
        (config / "settings.json").write_text(json.dumps({"models": {"quick": {
            "model": "fixture/fixture-model", "thinking": "low", "description": "Fixture worker"
        }}}))

        pi = launch_pi("tui1")
        check("TUI started", pi.poll() is None)

        # 1) Idle completion path.
        prompt("delegate-primary type=scout context=fresh task=echo-tools")
        done = wait_for(lambda: any("PRIMARY_RESULT:completed" in t for t in session_texts()), "idle PRIMARY_RESULT", 45)
        check("idle delegate completes with PRIMARY_RESULT", done)
        check("idle inbox has completed record", any(r.get("outcome") == "completed" for r in all_inboxes().values()), str(all_inboxes()))
        drain(1.5)

        # Escape while the parent is busy drops queued custom follow-ups in Pi.
        queued_before = notice_count()
        records_before = len(inbox_for("tui1"))
        mark = len(state["output"])
        prompt("delegate-primary type=scout context=fresh task=echo-tools then=escape")
        check("parent is busy in its Bash tool", wait_screen("sleep 20", mark, "parent Bash tool", 12))

        def saved_while_busy():
            drain(0.2)
            return len(inbox_for("tui1")) > records_before

        check("result is saved while its notice is queued", wait_for(saved_while_busy, "saved while busy", 12)
              and notice_count() == queued_before)
        send("\x1b")

        def recovered_notice():
            drain(0.2)
            return (notice_count() == queued_before + 1
                    and any(t.count("PRIMARY_RESULT:completed") >= 2 for t in session_texts()))

        check("Escape delivers the dropped notice through a new turn", wait_for(recovered_notice, "recovered notice and result", 12))
        drain(0.8)
        check("recovered notice was posted once", notice_count() == queued_before + 1)

        # 2) Long worker: widget shows the tool; Escape and picker dismissal preserve it.
        mark = len(state["output"])
        prompt("delegate-primary type=full context=fresh task=bash-gate then=wait")
        check("long worker running", wait_for(sleep_running, "bash-gate sleep running", 30), str(sleep45_pids()))
        elapsed = r"(?:\d+m)?\d+s"
        worker_row = rf"● \[quick\] Fixture full · bash · {elapsed} / {elapsed}"

        def shows_worker_row():
            drain(0.2)
            return re.search(worker_row, screen_from(mark)) is not None

        check("status widget shows the worker tool and both elapsed times",
              wait_for(shows_worker_row, "worker widget row", 5))
        send("\x1b")
        drain(1.5)
        check("Escape did not cancel worker", len(sleep45_pids()) > 0 and pi.poll() is None)

        mark = len(state["output"])
        prompt("/resume")
        check("resume picker opened", wait_screen("SUBAGENT: Fixture", mark, "resume picker", 20))
        send("\x1b")
        drain(1.2)
        check("picker dismissal preserved worker", len(sleep45_pids()) > 0, str(sleep45_pids()))

        # 3a) Commit /resume away: worker stops, record under original owner, no notice anywhere.
        notices_before = notice_count()
        mark = len(state["output"])
        prompt("/resume")
        check("resume picker reopened", wait_screen("SUBAGENT: Fixture", mark, "resume picker 2", 20))
        send("\x1b[B")
        drain(0.4)
        send("\r")
        saved = wait_for(lambda: cancelled_count("tui1") >= 1, "tui1 cancelled record after resume commit", 25)
        check("resume commit saved cancelled record under original owner", saved, str(inbox_for("tui1")))
        check("resume commit reaped worker", wait_for(lambda: len(sleep45_pids()) == 0, "sleep gone after resume", 15))
        drain(1.5)
        check("resume commit sent no notice anywhere", notice_count() == notices_before, f"{notices_before} -> {notice_count()}")

        # 4) Passive reopen of the original session: no replay, still unread.
        notices_before = notice_count()
        check("pi quits for reopen", quit_pi())
        pi = launch_pi("tui1")
        drain(3)
        check("reopen replays no notice", notice_count() == notices_before, f"{notices_before} -> {notice_count()}")
        record = next((r for r in inbox_for("tui1").values() if r.get("outcome") == "cancelled"), {})
        check("reopen leaves cancelled record unread", record.get("read") is False, str(record))

        # 3b) Committed /tree to a different branch (same session id): silent cancel.
        prompt("delegate-primary type=full context=fresh task=bash-gate then=wait")
        check("second long worker running", wait_for(sleep_running, "second bash-gate", 30))
        mark = len(state["output"])
        prompt("/tree")
        check("tree picker opened", wait_screen("Session Tree", mark, "tree picker", 20))
        send("\x1b")
        drain(1.2)
        check("tree dismissal preserved worker", len(sleep45_pids()) > 0)
        notices_before = notice_count()
        mark = len(state["output"])
        prompt("/tree")
        check("tree picker reopened", wait_screen("Session Tree", mark, "tree picker 2", 20))
        # Page up selects an earlier entry regardless of where the picker starts.
        send("\x1b[5~")
        drain(0.5)
        mark2 = len(state["output"])
        send("\r")
        if wait_screen("Summarize branch", mark2, "summarize prompt", 10):
            send("\r")
        saved2 = wait_for(lambda: cancelled_count("tui1") >= 2, "second cancelled record after tree", 25)
        check("tree commit saved cancelled record under same session id", saved2, str(inbox_for("tui1")))
        check("tree commit reaped worker", wait_for(lambda: len(sleep45_pids()) == 0, "sleep gone after tree", 15))
        drain(1.5)
        check("tree commit sent no notice", notice_count() == notices_before, f"{notices_before} -> {notice_count()}")

        # 3c) Committed /fork: worker cancelled under original owner, destination gets no notice.
        prompt("delegate-primary type=full context=fresh task=bash-gate then=wait")
        check("third long worker running", wait_for(sleep_running, "third bash-gate", 30))
        notices_before = notice_count()
        mark = len(state["output"])
        prompt("/fork")
        check("fork picker opened", wait_screen("delegate-primary", mark, "fork picker", 20))
        send("\x1b[B")
        drain(0.5)
        send("\r")
        saved3 = wait_for(lambda: cancelled_count("tui1") >= 3, "third cancelled record after fork", 25)
        check("fork commit saved cancelled record under original owner", saved3, str(inbox_for("tui1")))
        check("fork commit reaped worker", wait_for(lambda: len(sleep45_pids()) == 0, "sleep gone after fork", 15))
        drain(1.5)
        check("fork commit sent no notice anywhere", notice_count() == notices_before, f"{notices_before} -> {notice_count()}")
        # The forked destination flushes its file on its first message; its
        # editor may be pre-filled, so clear it before sending a plain marker.
        send("\x03")
        drain(0.5)
        prompt("plainhello987")
        def destination_has_marker():
            for path in sessions.rglob("*.jsonl"):
                if path.name.endswith("_tui1.jsonl"):
                    continue
                text = path.read_text(errors="ignore")
                if "plainhello987" in text and '"name":"SUBAGENT:' not in text:
                    return True
            return False
        check("fork destination session file created", wait_for(destination_has_marker, "fork destination file", 30))

        # 5) Quit in the destination session exits cleanly.
        def catalog_probe(stage, expected):
            mark = len(state["output"])
            prompt("catalog-probe " + stage)
            return wait_screen("CATALOG:" + stage + ":" + expected, mark, "catalog " + stage, 15)

        def reload_settings(text):
            (config / "settings.json").write_text(text)
            mark = len(state["output"])
            prompt("/reload")
            return wait_screen("Reloaded keybindings", mark, "Pi reload", 15)

        check("original catalog is declared before reload", catalog_probe("initial", "true:false:false:true"))
        updated = {"models": {"freshAlias": {
            "model": "fixture/fixture-model", "thinking": "low", "description": "New fixture alias"
        }}, "capabilities": {"freshCapability": {
            "description": "New fixture capability", "packages": ["git:fixture/not-installed"], "tools": ["lookup"]
        }}}
        check("Pi reloads changed config", reload_settings(json.dumps(updated)))
        check("new names replace old catalog after reload", catalog_probe("updated", "true:true:true:false"))
        check("malformed settings remove subagent on reload", reload_settings("{") and catalog_probe("malformed", "false:false:false:false"))
        updated["models"]["freshAlias"]["model"] = "fixture/missing"
        check("zero valid aliases remove subagent on reload", reload_settings(json.dumps(updated)) and catalog_probe("zero", "false:false:false:false"))
        check("pi exits on /quit", quit_pi())
    finally:
        proc = state["proc"]
        if proc is not None and proc.poll() is None:
            proc.send_signal(signal.SIGKILL)
        if state["fd"] is not None:
            try:
                os.close(state["fd"])
            except OSError:
                pass
        server.send_signal(signal.SIGTERM)
        try:
            server.wait(timeout=5)
        except Exception:
            server.kill()
        for pid in sleep45_pids():
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
        if os.environ.get("PSS_KEEP") or failures:
            print(f"kept temp root: {tmp}", flush=True)
            if failures:
                tail = strip_ansi(bytes(state["output"]))[-3000:]
                print(f"--- screen tail ---\n{tail}\n--- end screen tail ---", flush=True)
        else:
            import shutil
            shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n{checks - failures}/{checks} checks passed", flush=True)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
