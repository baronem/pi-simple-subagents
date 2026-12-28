// Preloaded into disposable Pi process trees. Count only actual Pi CLI
// invocations, not the worker's execve launcher or tool subprocesses.
const { appendFileSync, readFileSync } = require("node:fs");

if (process.argv[1] === process.env.PSS_TEST_PI_CLI) {
	const stat = readFileSync("/proc/self/stat", "utf8");
	const startTime = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
	const worker = Boolean(process.env.PI_SIMPLE_SUBAGENTS_WORKER);
	appendFileSync(process.env.PSS_TEST_LAUNCH_LOG, JSON.stringify({ pid: process.pid, startTime, worker }) + "\n");
}
