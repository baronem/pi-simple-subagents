// RpcClient has no detached-spawn option. Replace its child in place so the
// RPC PID is still the SDK worker process, but owns a Linux session across reparenting.
const { existsSync } = require("node:fs");
const { pathToFileURL } = require("node:url");
const target = process.env.PI_SIMPLE_SUBAGENTS_TARGET;
delete process.env.PI_SIMPLE_SUBAGENTS_TARGET;
if (!target) {
	console.error("Worker launcher did not receive a target entry point.");
	process.exit(1);
}
const args = process.argv.slice(2);
if (process.platform === "linux" && process.execve && existsSync("/usr/bin/setsid")) {
	process.execve("/usr/bin/setsid", ["setsid", process.execPath, target, ...args], process.env);
} else {
	process.argv[1] = target;
	import(pathToFileURL(target).href).catch(error => { console.error(error); process.exitCode = 1; });
}
