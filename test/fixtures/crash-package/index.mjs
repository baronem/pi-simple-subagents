import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Fail worker initialization only after a detached, independently expiring child
// has recorded its incarnation. The same installed entry is inert in the primary.
const ready = process.env.PSS_FIXTURE_CRASH_PID_FILE;
if (ready && process.env.PI_SIMPLE_SUBAGENTS_WORKER) {
	const hold = fileURLToPath(new URL("../hold.mjs", import.meta.url));
	const child = spawn(process.execPath, [hold, ready, "--ignore-term"], { detached: true, stdio: "ignore" });
	const stopped = new Promise((_, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) => reject(new Error(`detached fixture child exited before readiness (${code ?? signal})`)));
	});
	child.unref();
	const controller = new AbortController();
	const waitForReady = async () => {
		const deadline = performance.now() + 3000;
		for (;;) {
			try {
				await readFile(ready);
				return;
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
			}
			if (performance.now() >= deadline) throw new Error("detached fixture child did not become ready");
			await delay(20, undefined, { signal: controller.signal });
		}
	};
	try { await Promise.race([waitForReady(), stopped]); }
	finally { controller.abort(); }
	throw new Error("fixture initialization failed after spawning a detached process");
}

export default function () {}
