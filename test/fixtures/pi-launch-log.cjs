// Preloaded into disposable Pi process trees. Record only the primary Pi CLI
// and the SDK worker in the process that actually runs them: at preload time
// the worker-launch.cjs shim still has itself as argv[1], and after execve
// the SDK worker is a fresh Node image with the SDK entry as argv[1] (same
// PID). Tool subprocesses inherit NODE_OPTIONS but have other entry points,
// so exact expected-entry matching keeps them out of the counts. When
// PSS_TEST_SDK_WORKER is set (TUI/RPC harnesses) the SDK match is exact and
// canonicalised, so installed-copy and symlinked checkouts work; without it
// we fall back to the worker-sdk.mjs basename for older callers.
const { appendFileSync, readFileSync, realpathSync } = require("node:fs");
const { basename, resolve } = require("node:path");

function canonical(path) {
	try { return realpathSync(path); } catch { return resolve(path); }
}
function sameEntry(actual, expected) {
	return Boolean(actual && expected && canonical(actual) === canonical(expected));
}

const entry = process.argv[1];
const logPath = process.env.PSS_TEST_LAUNCH_LOG;
const sdkWorker = Boolean(entry && process.env.PI_SIMPLE_SUBAGENTS_WORKER &&
	(process.env.PSS_TEST_SDK_WORKER
		? sameEntry(entry, process.env.PSS_TEST_SDK_WORKER)
		: basename(entry) === "worker-sdk.mjs"));
const primaryCli = sameEntry(entry, process.env.PSS_TEST_PI_CLI);
if (logPath && entry && (sdkWorker || primaryCli)) {
	const stat = readFileSync("/proc/self/stat", "utf8");
	const startTime = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
	appendFileSync(logPath, JSON.stringify({ pid: process.pid, startTime, worker: sdkWorker, entry: canonical(entry) }) + "\n");
}
