import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

// Start a detached process that ignores SIGTERM, then fail initialization.
const child = spawn(
	process.execPath,
	["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
	{ detached: true, stdio: "ignore" },
);
child.unref();
const pidFile = process.env.PSS_FIXTURE_CRASH_PID_FILE;
if (pidFile) writeFileSync(pidFile, String(child.pid), "utf8");
// Give the child time to install its SIGTERM handler before this extension throws.
await new Promise((resolve) => setTimeout(resolve, 150));
throw new Error("fixture initialization failed after spawning a detached process");
