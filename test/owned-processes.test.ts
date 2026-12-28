import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

interface ProcessIdentity {
	pid: number;
	startTime: string;
}

interface OwnedProcesses {
	readIdentity(pid: number): ProcessIdentity | undefined;
	isAlive(identity: ProcessIdentity | undefined): boolean;
	listOwned(token: string): ProcessIdentity[];
	reapOwned(
		token: string,
		options?: { graceMs?: number; killMs?: number; pollMs?: number },
	): Promise<{ terminated: ProcessIdentity[]; killed: ProcessIdentity[] }>;
}

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const holdScript = join(fixturesDir, "hold.mjs");
const reaperScript = join(fixturesDir, "owned-processes.mjs");
const ownedProcesses = (await import(pathToFileURL(reaperScript).href)) as OwnedProcesses;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		if (predicate()) return;
		await sleep(10);
	}
	throw new Error(`timed out waiting for ${label}`);
}

function spawnSleeper(token: string, env: NodeJS.ProcessEnv = {}): ChildProcess {
	return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
		env: { ...process.env, SIMPLE_SUBAGENT_TEST_OWNER: token, ...env },
		stdio: "ignore",
	});
}

async function cleanupToken(token: string): Promise<void> {
	await ownedProcesses.reapOwned(token, { graceMs: 50, killMs: 500, pollMs: 10 }).catch(() => undefined);
}

test("listOwned matches exact env entries and isAlive requires the exact incarnation", async () => {
	const baseToken = `helper-prefix-${randomUUID()}`;
	const otherToken = `${baseToken}-suffix`;
	const sleeper = spawnSleeper(otherToken);
	let identity: ProcessIdentity | undefined;
	try {
		await waitFor(
			() => ownedProcesses.listOwned(otherToken).some((entry) => entry.pid === sleeper.pid),
			"sleeper ownership",
		);
		identity = ownedProcesses.readIdentity(sleeper.pid ?? 0);
		assert.ok(identity);
		assert.deepEqual(ownedProcesses.listOwned(baseToken), []);
		assert.deepEqual(ownedProcesses.listOwned(otherToken), [identity]);
		assert.equal(ownedProcesses.isAlive(identity), true);
		assert.equal(ownedProcesses.isAlive({ ...identity, startTime: `${identity.startTime}0` }), false);
	} finally {
		await cleanupToken(otherToken);
		if (identity) await waitFor(() => !ownedProcesses.isAlive(identity!), "sleeper exit");
	}
});

test("reapOwned removes a detached descendant after its parent exits and forces SIGKILL", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pss-owned-"));
	const token = `helper-detached-${randomUUID()}`;
	const readyPath = join(dir, "grandchild-ready.json");
	const parentScript = `const { spawn } = require("node:child_process");
spawn(process.execPath, ${JSON.stringify([holdScript, readyPath, "--ignore-term"])}, { detached: true, stdio: "ignore" }).unref();`;
	const parent = spawn(process.execPath, ["-e", parentScript], {
		env: { ...process.env, SIMPLE_SUBAGENT_TEST_OWNER: token, SIMPLE_SUBAGENT_HOLD_TTL_MS: "15000" },
		stdio: "ignore",
	});
	try {
		await waitFor(() => parent.exitCode !== null || parent.signalCode !== null, "detached child's parent to exit");
		assert.equal(parent.exitCode, 0);
		await waitFor(() => existsSync(readyPath), "detached child readiness");
		const identity = JSON.parse(readFileSync(readyPath, "utf8")) as ProcessIdentity;
		assert.ok(ownedProcesses.isAlive(identity), "detached grandchild should be running");
		assert.deepEqual(ownedProcesses.listOwned(token), [identity]);

		const report = await ownedProcesses.reapOwned(token, {
			graceMs: 100,
			killMs: 1000,
			pollMs: 10,
		});
		assert.deepEqual(report.terminated, [identity]);
		assert.deepEqual(report.killed, [identity]);
		assert.equal(ownedProcesses.isAlive(identity), false);
		assert.deepEqual(ownedProcesses.listOwned(token), []);
	} finally {
		if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
		await cleanupToken(token);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("hold publishes its identity, exits on release, and expires without a harness", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pss-hold-"));
	const token = `helper-hold-${randomUUID()}`;
	const readyPath = join(dir, "ready.json");
	let child: ChildProcess | undefined;
	let identity: ProcessIdentity | undefined;
	try {
		child = spawn(process.execPath, [holdScript, readyPath], {
			env: {
				...process.env,
				SIMPLE_SUBAGENT_TEST_OWNER: token,
				SIMPLE_SUBAGENT_HOLD_TTL_MS: "400",
			},
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
			child!.once("exit", (code, signal) => resolve({ code, signal })),
		);
		assert.ok(child.pid);
		await waitFor(() => existsSync(readyPath), `hold readiness: ${stderr}`);
		identity = JSON.parse(readFileSync(readyPath, "utf8")) as ProcessIdentity;
		assert.equal(identity.pid, child.pid);
		assert.deepEqual(identity, ownedProcesses.readIdentity(identity.pid));
		assert.deepEqual(ownedProcesses.listOwned(token), [identity]);

		writeFileSync(`${readyPath}.release`, "");
		await waitFor(() => !ownedProcesses.isAlive(identity!), "hold release");
		assert.equal((await exit).code, 0);
		await waitFor(() => ownedProcesses.listOwned(token).length === 0, "hold cleanup");

		// A second hold without a release file must expire on its own.
		const expiringPath = join(dir, "expiring.json");
		const expiring = spawn(process.execPath, [holdScript, expiringPath], {
			env: {
				...process.env,
				SIMPLE_SUBAGENT_TEST_OWNER: token,
				SIMPLE_SUBAGENT_HOLD_TTL_MS: "100",
			},
			stdio: "ignore",
		});
		const expiringExit = new Promise<number | null>((resolve) =>
			expiring.once("exit", (code) => resolve(code)),
		);
		try {
			await waitFor(() => existsSync(expiringPath), "expiring hold readiness");
			const expiringIdentity = JSON.parse(readFileSync(expiringPath, "utf8")) as ProcessIdentity;
			assert.equal(expiringIdentity.pid, expiring.pid);
			await waitFor(() => !ownedProcesses.isAlive(expiringIdentity), "hold expiry");
			assert.equal(await expiringExit, 0);
		} finally {
			if (expiring.exitCode === null && expiring.signalCode === null) expiring.kill("SIGKILL");
		}
	} finally {
		if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await cleanupToken(token);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("reaper CLI is silent on success, reports failures on stderr, and does not kill its caller", async () => {
	const token = `helper-cli-${randomUUID()}`;
	const sleeper = spawnSleeper(token);
	let identity: ProcessIdentity | undefined;
	try {
		await waitFor(
			() => ownedProcesses.listOwned(token).some((entry) => entry.pid === sleeper.pid),
			"sleeper ownership",
		);
		identity = ownedProcesses.readIdentity(sleeper.pid ?? 0);
		assert.ok(identity);
		const result = spawnSync(process.execPath, [reaperScript, token], {
			env: { ...process.env, SIMPLE_SUBAGENT_TEST_OWNER: token },
			encoding: "utf8",
			timeout: 5000,
		});
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout, "");
		assert.equal(result.stderr, "");
		assert.equal(ownedProcesses.isAlive(identity), false);
		assert.deepEqual(ownedProcesses.listOwned(token), []);

		const usageFailure = spawnSync(process.execPath, [reaperScript], {
			encoding: "utf8",
			timeout: 5000,
		});
		assert.notEqual(usageFailure.status, 0);
		assert.equal(usageFailure.stdout, "");
		assert.match(usageFailure.stderr, /Usage:/);
	} finally {
		await cleanupToken(token);
	}
});
