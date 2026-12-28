import { execFile, spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Parse `ps -eo pid=,ppid=` output into a ppid -> child-pids map. */
export function parsePsOutput(output: string): Map<number, number[]> {
	const childrenByParent = new Map<number, number[]>();
	for (const line of output.split("\n")) {
		const parts = line.trim().split(/\s+/).filter(Boolean);
		if (parts.length < 2) continue;
		const pid = Number(parts[0]);
		const ppid = Number(parts[1]);
		if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
		const siblings = childrenByParent.get(ppid) ?? [];
		siblings.push(pid);
		childrenByParent.set(ppid, siblings);
	}
	return childrenByParent;
}

/** All descendants of `rootPid` (deepest generation last), from a parsed ps table. */
export function collectDescendants(rootPid: number, childrenByParent: Map<number, number[]>): number[] {
	const result: number[] = [];
	const seen = new Set<number>([rootPid]);
	const queue = [...(childrenByParent.get(rootPid) ?? [])];
	while (queue.length > 0) {
		const pid = queue.shift()!;
		if (seen.has(pid)) continue;
		seen.add(pid);
		result.push(pid);
		queue.push(...(childrenByParent.get(pid) ?? []));
	}
	return result;
}

/**
 * Descendants of `rootPid`, or `undefined` when the process listing itself
 * failed. Callers confirming cleanup must not treat a failed listing as an
 * empty tree.
 */
export async function listDescendantsStrict(rootPid: number): Promise<number[] | undefined> {
	try {
		const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid="], { timeout: 5000 });
		return collectDescendants(rootPid, parsePsOutput(stdout));
	} catch {
		return undefined;
	}
}

/** A session ID survives reparenting and changes to a child's process group. */
export function listOwnedProcesses(session: number | undefined, token: string): Map<number, string> | undefined {
	const owned = new Map<number, string>();
	const marker = Buffer.from(`\0PI_SIMPLE_SUBAGENTS_OWNER=${token}\0`);
	try {
		for (const name of readdirSync("/proc")) {
			if (!/^\d+$/.test(name)) continue;
			const pid = Number(name);
			const stat = readProcStat(pid);
			if (!stat || stat.state === "Z") continue;
			let matches = session !== undefined && stat.session === session;
			// Pi's Bash tool starts a detached session. Identify those descendants
			// via the inherited nonce even if they have already been reparented.
			if (!matches) {
				try {
					const env = readFileSync(`/proc/${pid}/environ`);
					matches = Buffer.concat([Buffer.from([0]), env]).includes(marker);
				} catch { /* unrelated or gone; ownership cannot be inferred from this PID */ }
			}
			if (matches && procIdentity(pid) === stat.starttime) owned.set(pid, stat.starttime);
		}
		return owned;
	} catch { return undefined; }
}

export async function listDescendants(rootPid: number): Promise<number[]> {
	return (await listDescendantsStrict(rootPid)) ?? [];
}

export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

export interface ProcStat {
	state: string;
	ppid: number;
	session: number;
	/** Field 22 of /proc/<pid>/stat: identifies a pid incarnation. */
	starttime: string;
}

/** Parse a Linux `/proc/<pid>/stat` line (comm may contain spaces/parens). */
export function parseProcStat(text: string): ProcStat | undefined {
	const close = text.lastIndexOf(")");
	if (close < 0) return undefined;
	const rest = text.slice(close + 2).trim().split(/\s+/);
	// rest[0] is field 3 (state); starttime is field 22 -> rest[19].
	if (rest.length < 20) return undefined;
	const ppid = Number(rest[1]);
	const session = Number(rest[3]);
	if (!Number.isInteger(ppid) || !Number.isInteger(session)) return undefined;
	return { state: rest[0]!, ppid, session, starttime: rest[19]! };
}

export function readProcStat(pid: number): ProcStat | undefined {
	try {
		return parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * Process identity token for stale-pid guards: the /proc starttime on Linux,
 * undefined on platforms without it (best effort there).
 */
export function procIdentity(pid: number): string | undefined {
	return readProcStat(pid)?.starttime;
}

/** True when the pid's identity no longer matches `expected` (pid reused or gone). */
export function identityStale(pid: number, expected: string | undefined): boolean {
	if (expected === undefined) return false;
	const current = procIdentity(pid);
	return current !== undefined && current !== expected;
}

function isZombieDarwin(pid: number): boolean {
	try {
		const { stdout } = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
		return (stdout ?? "").includes("Z");
	} catch {
		return false;
	}
}

/** A zombie has exited and awaits reaping; it is not a running command. */
export function isZombie(pid: number): boolean {
	if (process.platform === "linux") {
		return readProcStat(pid)?.state === "Z";
	}
	if (process.platform === "darwin") return isZombieDarwin(pid);
	return false;
}

/** Alive and not a zombie: the state that matters for cleanup confirmation. */
export function isRunning(pid: number): boolean {
	return isAlive(pid) && !isZombie(pid);
}

export function signalPid(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(pid, signal);
	} catch {
		/* already gone */
	}
}

export async function waitForPidsGone(
	pids: readonly number[],
	timeoutMs: number,
	options: { pollMs?: number; alive?: (pid: number) => boolean } = {},
): Promise<boolean> {
	const alive = options.alive ?? isRunning;
	const pollMs = options.pollMs ?? 25;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pids.every((pid) => !alive(pid))) return true;
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
	return pids.every((pid) => !alive(pid));
}
