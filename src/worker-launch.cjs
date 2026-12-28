// RpcClient has no detached-spawn option. Replace its child in place so the
// RPC PID is still the Pi process, but owns a Linux session across reparenting.
const { existsSync } = require("node:fs");
const { pathToFileURL } = require("node:url");
const cli = process.env.PI_SIMPLE_SUBAGENTS_CLI;
delete process.env.PI_SIMPLE_SUBAGENTS_CLI;
const args = process.argv.slice(2);
if (process.platform === "linux" && process.execve && existsSync("/usr/bin/setsid")) {
	process.execve("/usr/bin/setsid", ["setsid", process.execPath, cli, ...args], process.env);
} else {
	process.argv[1] = cli;
	import(pathToFileURL(cli).href).catch(error => { console.error(error); process.exitCode = 1; });
}
