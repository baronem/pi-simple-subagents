import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const OWNER_ENV = "SIMPLE_SUBAGENT_TEST_OWNER";
const unavailable = new Set(["ENOENT", "ENOTDIR", "ESRCH", "EACCES", "EPERM"]);

function procFile(pid, file) {
	try { return readFileSync(`/proc/${pid}/${file}`, "utf8"); }
	catch (error) {
		// Processes may vanish during a scan, and other users' environments
		// are not readable. Any other observation failure is not proof of exit.
		if (!unavailable.has(error.code)) throw error;
	}
}

function readStat(pid) {
	const text = procFile(pid, "stat");
	if (text === undefined) return;
	const end = text.lastIndexOf(")");
	const fields = text.slice(end + 2).trim().split(/\s+/);
	if (end < 0 || !/^\d+$/.test(fields[19] ?? "")) throw new Error(`Invalid /proc/${pid}/stat`);
	return { state: fields[0], parent: Number(fields[1]), startTime: fields[19] };
}

/** @returns {{ pid: number, startTime: string } | undefined} */
export function readIdentity(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return;
	const stat = readStat(pid);
	if (stat && !["Z", "X", "x"].includes(stat.state)) return { pid, startTime: stat.startTime };
}

/** @param {{ pid: number, startTime: string } | undefined} identity */
export function isAlive(identity) {
	return !!identity && typeof identity.startTime === "string" && readIdentity(identity.pid)?.startTime === identity.startTime;
}

function ancestors() {
	const result = new Set();
	for (let pid = process.pid; pid > 0 && !result.has(pid); pid = readStat(pid)?.parent ?? 0) result.add(pid);
	return result;
}

/** Detached descendants keep their initial environment even after reparenting. */
export function listOwned(token) {
	if (typeof token !== "string" || !token || token.includes("\0")) throw new Error("Expected a nonempty test ownership token");
	const entry = `${OWNER_ENV}=${token}`;
	const protectedPids = ancestors();
	const result = [];
	// In particular, a failed readdirSync must never look like an empty listing.
	for (const name of readdirSync("/proc")) {
		const pid = Number(name);
		if (!/^\d+$/.test(name) || protectedPids.has(pid)) continue;
		const identity = readIdentity(pid);
		if (identity && procFile(pid, "environ")?.split("\0").includes(entry) && isAlive(identity)) result.push(identity);
	}
	return result.sort((a, b) => a.pid - b.pid);
}

/**
 * Signal only observed, incarnation-matched processes. Rescan through both
 * phases in case an owned process forks while shutdown is in progress.
 */
export async function reapOwned(token, { graceMs = 1000, killMs = 1000, pollMs = 25 } = {}) {
	if (![graceMs, killMs, pollMs].every((value) => Number.isFinite(value) && value >= 0)) {
		throw new Error("Cleanup durations must be finite nonnegative milliseconds");
	}
	const known = new Map();
	const issues = new Set();
	let live = [];
	let emptyScan = false;
	let confirmed = false;
	function observe() {
		confirmed = false;
		try {
			for (const id of listOwned(token)) {
				const key = `${id.pid}:${id.startTime}`;
				if (!known.has(key)) known.set(key, id);
			}
			live = [...known.values()].filter(isAlive);
			// A process may fork and exit after readdir took its snapshot.
			confirmed = emptyScan && live.length === 0;
			emptyScan = live.length === 0;
		} catch (error) {
			emptyScan = false;
			if (issues.size < 6) issues.add(`process observation: ${error.message}`);
		}
	}
	async function phase(signal, allowance) {
		const deadline = performance.now() + allowance;
		const sent = new Set();
		for (;;) {
			observe();
			if (confirmed) break;
			for (const id of live) {
				try {
					if (sent.has(id) || !isAlive(id)) continue;
					process.kill(id.pid, signal);
					sent.add(id);
				} catch (error) {
					if (error.code !== "ESRCH" && issues.size < 6) issues.add(`${signal} to ${id.pid}: ${error.message}`);
				}
			}
			const left = deadline - performance.now();
			if (left <= 0) break;
			await delay(Math.min(pollMs, left));
		}
		return [...sent];
	}
	const terminated = await phase("SIGTERM", graceMs);
	const killed = confirmed ? [] : await phase("SIGKILL", killMs);
	if (!confirmed) observe();
	if (!confirmed) {
		throw new Error(`Could not confirm cleanup of test-owned token ${JSON.stringify(token)}: ${[
			...live.map(({ pid, startTime }) => `live PID ${pid} (startTime ${startTime})`), ...issues,
		].join("; ")}`);
	}
	return { terminated, killed };
}

async function main([token, ...args]) {
	const keys = { "--grace-ms": "graceMs", "--kill-ms": "killMs", "--poll-ms": "pollMs" };
	const options = {};
	if (!token || args.length % 2) throw new Error("Usage: node owned-processes.mjs <token> [--grace-ms N] [--kill-ms N] [--poll-ms N]");
	for (let i = 0; i < args.length; i += 2) {
		if (!Object.hasOwn(keys, args[i]) || !/^\d+$/.test(args[i + 1])) throw new Error(`Invalid cleanup option: ${args.slice(i, i + 2).join(" ")}`);
		options[keys[args[i]]] = Number(args[i + 1]);
	}
	await reapOwned(token, options);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	try { await main(process.argv.slice(2)); }
	catch (error) { console.error(error.message); process.exitCode = 1; }
}
