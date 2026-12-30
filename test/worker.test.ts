import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { test } from "node:test";
import { assistantText, classifyWorkerResult, resolvePiCliPath } from "../src/worker.ts";
import { collectDescendants, identityStale, isAlive, isRunning, listDescendants, parsePsOutput, parseProcStat, procIdentity, signalPid, waitForPidsGone } from "../src/process-tree.ts";

test("assistantText joins text blocks only", () => {
	assert.equal(
		assistantText({
			content: [
				{ type: "text", text: "hello " },
				{ type: "thinking", thinking: "secret" },
				{ type: "text", text: "world" },
			],
		}),
		"hello world",
	);
	assert.equal(assistantText(undefined), "");
	assert.equal(assistantText({ content: "nope" }), "");
});

test("classifyWorkerResult: cancellation wins over any partial answer", () => {
	assert.deepEqual(
		classifyWorkerResult({
			cancelRequested: true,
			settledAborted: true,
			lastAssistant: { text: "partial", stopReason: "aborted" },
		}),
		{ kind: "cancelled", message: "The worker was cancelled before it finished." },
	);
});

test("classifyWorkerResult: error, unexpected abort, empty, and success", () => {
	assert.equal(
		classifyWorkerResult({
			cancelRequested: false,
			settledAborted: false,
			lastAssistant: { text: "", stopReason: "error", errorMessage: "provider down" },
		}).kind,
		"failed",
	);
	const failed = classifyWorkerResult({
		cancelRequested: false,
		settledAborted: false,
		lastAssistant: { text: "", stopReason: "error", errorMessage: "provider down" },
	});
	assert.equal(failed.kind, "failed");
	if (failed.kind === "failed") assert.match(failed.message, /provider down/);
	assert.equal(
		classifyWorkerResult({ cancelRequested: false, settledAborted: true, lastAssistant: { text: "x", stopReason: "stop" } }).kind,
		"failed",
	);
	assert.equal(
		classifyWorkerResult({ cancelRequested: false, settledAborted: false, lastAssistant: { text: "  ", stopReason: "stop" } }).kind,
		"failed",
	);
	assert.equal(
		classifyWorkerResult({ cancelRequested: false, settledAborted: false }).kind,
		"failed",
	);
	assert.deepEqual(
		classifyWorkerResult({
			cancelRequested: false,
			settledAborted: false,
			lastAssistant: { text: "the answer", stopReason: "stop" },
		}),
		{ kind: "completed", text: "the answer" },
	);
});

test("resolvePiCliPath prefers package dist before argv fallbacks", () => {
	const exists = (p: string) => p.endsWith("dist/cli.js") || p === "/somewhere/pi";
	assert.equal(resolvePiCliPath("/pkg", "/unrelated/test.js", exists), "/pkg/dist/cli.js");
	assert.equal(
		resolvePiCliPath("/pkg", "/somewhere/pi", (p) => p === "/somewhere/pi"),
		"/somewhere/pi",
	);
	assert.equal(resolvePiCliPath(undefined, undefined, () => false), undefined);
});

test("ps parsing collects all descendants", () => {
	const table = parsePsOutput("  100     1\n  200   100\n  300   200\n  400     1\n");
	assert.deepEqual(collectDescendants(100, table), [200, 300]);
	assert.deepEqual(collectDescendants(999, table), []);
});

test("forced tree cleanup kills a live shell descendant tree", async () => {
	const child: ChildProcess = spawn("bash", ["-c", "sleep 30 & sleep 30 & wait"], {
		stdio: "ignore",
	});
	try {
		assert.ok(child.pid);
		await new Promise((resolve) => setTimeout(resolve, 300));
		const descendants = await listDescendants(child.pid);
		assert.ok(descendants.length >= 2, `expected shell descendants, got ${descendants.join(",")}`);
		for (const pid of descendants) signalPid(pid, "SIGKILL");
		signalPid(child.pid, "SIGKILL");
		assert.ok(await waitForPidsGone([child.pid, ...descendants], 3000));
		assert.ok(!isRunning(child.pid)); // zombie counts as stopped
	} finally {
		try {
			if (child.pid && isAlive(child.pid)) signalPid(child.pid, "SIGKILL");
		} catch {
			/* ignore */
		}
	}
});

test("parseProcStat handles spaced comm, zombie state, and starttime", () => {
	const stat = parseProcStat("123 (my weird proc) Z 999 123 123 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 1 0 424242 1000000");
	assert.equal(stat?.state, "Z");
	assert.equal(stat?.ppid, 999);
	assert.equal(stat?.starttime, "424242");
	assert.equal(parseProcStat("garbage"), undefined);
});

test("identityStale distinguishes pid incarnations", () => {
	const own = procIdentity(process.pid);
	if (own) {
		assert.equal(identityStale(process.pid, own), false);
		assert.equal(identityStale(process.pid, "1"), true);
	}
	assert.equal(identityStale(process.pid, undefined), false);
});

test("resolvePiSdkEntry resolves the hosting package root import export", async () => {
	const { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { getPackageDir } = await import("@earendil-works/pi-coding-agent");
	const { resolvePiSdkEntry } = await import("../src/worker.ts");
	const dir = mkdtempSync(join(tmpdir(), "pss-sdk-entry-"));
	try {
		mkdirSync(join(dir, "dist"));
		writeFileSync(join(dir, "dist", "index.js"), "export {};\n");
		writeFileSync(join(dir, "package.json"), JSON.stringify({
			name: "fixture-pi",
			exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
		}));
		assert.equal(resolvePiSdkEntry(dir), join(dir, "dist", "index.js"));
		assert.equal(resolvePiSdkEntry(dir, () => false), undefined);
		assert.equal(resolvePiSdkEntry(undefined), undefined);
		rmSync(join(dir, "dist", "index.js"));
		assert.equal(resolvePiSdkEntry(dir), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	const hosted = resolvePiSdkEntry(getPackageDir());
	assert.ok(hosted && existsSync(hosted), "installed Pi SDK root entry should exist");
});

test("worker launcher requires the target env and ignores the legacy CLI env", async () => {
	const { fileURLToPath } = await import("node:url");
	const launcher = fileURLToPath(new URL("../src/worker-launch.cjs", import.meta.url));
	const env: NodeJS.ProcessEnv = { ...process.env, PI_SIMPLE_SUBAGENTS_CLI: "/legacy/worker.mjs" };
	delete env.PI_SIMPLE_SUBAGENTS_TARGET;
	const result = spawnSync(process.execPath, [launcher], { env, encoding: "utf8" });
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /did not receive a target entry point/);
});

test("createWorkerManifest flattens the loadout and launch fields", async () => {
	const { createWorkerManifest } = await import("../src/worker.ts");
	const base = {
		cwd: "/project",
		agentDir: "/agent",
		sessionFile: "/sessions/fork.jsonl",
		projectTrusted: true,
		thinking: "high",
		loadout: {
			access: {},
			entries: ["/guard.ts", "/ext.mjs", "/verifier.ts"],
			sources: { read: ["/guard.ts"], search: ["/ext.mjs"] },
			missing: [],
		},
	};
	const manifest = createWorkerManifest(
		{ ...base, provider: "fixture", modelId: "fixture-model" },
		"/tmp/ready",
		"token-1",
		"/host/pi/dist/index.js",
	);
	assert.deepEqual(manifest, {
		access: {},
		entries: ["/guard.ts", "/ext.mjs", "/verifier.ts"],
		sources: { read: ["/guard.ts"], search: ["/ext.mjs"] },
		missing: [],
		cwd: "/project",
		agentDir: "/agent",
		sessionFile: "/sessions/fork.jsonl",
		projectTrusted: true,
		sdkEntry: "/host/pi/dist/index.js",
		marker: "/tmp/ready",
		token: "token-1",
		expected: { provider: "fixture", modelId: "fixture-model", thinking: "high" },
	});
	assert.equal("sessionDir" in manifest, false);
	const withSessionDir = createWorkerManifest(
		{ ...base, sessionDir: "/sessions", provider: "fixture", modelId: "fixture-model" },
		"/tmp/ready",
		"token-2",
		"/host/pi/dist/index.js",
	);
	assert.equal(withSessionDir.sessionDir, "/sessions");
});

test("parseExtensionStartupReport validates tokens, failures, and stable collisions", async () => {
	const {
		formatExtensionStartupFailure,
		parseExtensionStartupReport,
		readExtensionStartupReport,
	} = await import("../src/worker.ts");
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const dir = mkdtempSync(join(tmpdir(), "pss-report-"));
	try {
		assert.deepEqual(parseExtensionStartupReport(JSON.stringify({ token: "t", kind: "success" }), "t"), {
			status: "ok",
			report: { token: "t", kind: "success" },
		});
		assert.equal(parseExtensionStartupReport(JSON.stringify({ token: "other", kind: "success" }), "t").status, "invalid");
		assert.equal(parseExtensionStartupReport("not json", "t").status, "invalid");
		assert.deepEqual(parseExtensionStartupReport(JSON.stringify({ token: "t", kind: "load_failure", message: "boom" }), "t"), {
			status: "ok",
			report: { token: "t", kind: "load_failure", message: "boom" },
		});
		assert.equal(parseExtensionStartupReport(JSON.stringify({ token: "t", kind: "load_failure", message: " " }), "t").status, "invalid");
		const loadFailure = formatExtensionStartupFailure(
			{ token: "t", kind: "load_failure", message: "/selected/hook.mjs: Failed to load extension: hook exploded" },
			"fixture/model",
		);
		assert.equal(loadFailure, "Worker failed to start (model fixture/model): /selected/hook.mjs: Failed to load extension: hook exploded");
		const missingModelFailure = formatExtensionStartupFailure(
			{ token: "t", kind: "load_failure", message: "Configured worker model fixture/missing-model is not in the worker model registry." },
			"fixture/missing-model",
		);
		assert.equal(missingModelFailure, "Worker failed to start (model fixture/missing-model): Configured worker model fixture/missing-model is not in the worker model registry.");
		assert.doesNotMatch(missingModelFailure, /selected extension failed to load/i);
		const collision = parseExtensionStartupReport(JSON.stringify({
			token: "t",
			kind: "collision",
			conflicts: [
				{ name: "zeta", entries: ["/z", "/a"] },
				{ name: "alpha", entries: ["/b", "/a", "/b"] },
			],
		}), "t");
		assert.equal(collision.status, "ok");
		if (collision.status === "ok" && collision.report.kind === "collision") {
			assert.deepEqual(collision.report.conflicts, [
				{ name: "alpha", entries: ["/a", "/b"] },
				{ name: "zeta", entries: ["/a", "/z"] },
			]);
			const formatted = formatExtensionStartupFailure(collision.report, "fixture/model");
			assert.match(formatted, /collision/);
			assert.match(formatted, /tool "alpha" is registered by \/a, \/b/);
			assert.match(formatted, /tool "zeta" is registered by \/a, \/z/);
		}
		assert.equal(parseExtensionStartupReport(JSON.stringify({
			token: "t", kind: "collision", conflicts: [{ name: "x", entries: ["/same"] }],
		}), "t").status, "invalid");
		assert.equal(parseExtensionStartupReport(JSON.stringify({
			token: "t", kind: "collision", conflicts: [{ name: "x", entries: ["/a", "/a"] }],
		}), "t").status, "invalid");
		assert.deepEqual(readExtensionStartupReport(join(dir, "ready"), "t"), { status: "missing" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function fakeWorkerSource(): string {
	return `import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
const manifest = JSON.parse(process.env.PI_SIMPLE_SUBAGENTS_WORKER);
const config = JSON.parse(readFileSync(join(process.cwd(), "fake-worker.json"), "utf8"));
if (config.checkEnv) {
	const problems = [];
	if (process.env.PI_CODING_AGENT_DIR !== manifest.agentDir) problems.push("agent dir");
	if (process.env.PI_OFFLINE !== "1") problems.push("offline");
	if (process.env.PI_SKIP_VERSION_CHECK !== "1") problems.push("version check");
	if (process.env.PI_SIMPLE_SUBAGENTS_TARGET !== undefined) problems.push("target env");
	if (problems.length) {
		process.stderr.write("environment mismatch: " + problems.join(", ") + "\\n");
		process.exit(3);
	}
}
if (config.expectedManifest) {
	for (const [key, value] of Object.entries(config.expectedManifest)) {
		if (JSON.stringify(manifest[key]) !== JSON.stringify(value)) {
			process.stderr.write("manifest mismatch for " + key + ": " + JSON.stringify(manifest[key]) + "\\n");
			process.exit(3);
		}
	}
}
if (config.report === "success") {
	writeFileSync(manifest.marker + ".extensions", JSON.stringify({ token: manifest.token, kind: "success" }));
} else if (config.report === "load_failure") {
	writeFileSync(manifest.marker + ".extensions", JSON.stringify({ token: manifest.token, kind: "load_failure", message: config.message ?? "hook failed" }));
} else if (config.report === "collision") {
	writeFileSync(manifest.marker + ".extensions", JSON.stringify({ token: manifest.token, kind: "collision", conflicts: config.conflicts }));
} else if (config.report === "wrong_token") {
	writeFileSync(manifest.marker + ".extensions", JSON.stringify({ token: "wrong-token", kind: "collision", conflicts: config.conflicts }));
}
if (config.marker) {
	writeFileSync(manifest.marker, JSON.stringify({
		token: manifest.token,
		access: manifest.access === "inherit" ? "inherit" : "explicit",
		active: Object.keys(manifest.sources),
		missing: [],
	}));
}
if (typeof config.exitCode === "number") {
	if (config.stderr) process.stderr.write(config.stderr + "\\n");
	process.exit(config.exitCode);
}
const respond = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
	let message;
	try { message = JSON.parse(line); } catch { return; }
	if (message.type === "get_state") {
		respond({
			id: message.id,
			type: "response",
			command: "get_state",
			success: true,
			data: {
				model: { provider: manifest.expected.provider, id: manifest.expected.modelId },
				thinkingLevel: manifest.expected.thinking,
			},
		});
	} else if (message.type === "prompt") {
		if (config.promptMarker) writeFileSync(config.promptMarker, message.message);
		respond({ id: message.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
	} else {
		respond({ id: message.id, type: "response", command: message.type, success: true, data: {} });
	}
});
`;
}

async function setupFakeWorkerScenario(config: Record<string, unknown>) {
	const { mkdirSync, mkdtempSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { getPackageDir } = await import("@earendil-works/pi-coding-agent");
	const { resolvePiSdkEntry } = await import("../src/worker.ts");
	const dir = mkdtempSync(join(tmpdir(), "pss-transport-"));
	const cwd = join(dir, "project");
	const agentDir = join(dir, "agent");
	const sessionDir = join(dir, "sessions");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	mkdirSync(sessionDir);
	const workerEntry = join(dir, "fake-worker.mjs");
	const promptMarker = join(dir, "prompted");
	writeFileSync(workerEntry, fakeWorkerSource());
	writeFileSync(join(cwd, "fake-worker.json"), JSON.stringify({ promptMarker, ...config }));
	const sdkEntry = resolvePiSdkEntry(getPackageDir());
	assert.ok(sdkEntry);
	const loadout = {
		access: {},
		entries: ["/guard.ts", "/selected.mjs", "/verifier.ts"],
		sources: { read: ["/guard.ts"], search: ["/selected.mjs"] },
		missing: [],
	};
	const spec = {
		cwd,
		agentDir,
		sessionDir,
		sessionFile: join(sessionDir, "fork.jsonl"),
		projectTrusted: false,
		thinking: "off",
		provider: "fixture",
		modelId: "fixture-model",
		task: "inspect this",
		loadout,
	};
	return { dir, cwd, agentDir, sessionDir, workerEntry, sdkEntry, promptMarker, spec };
}

async function awaitDone(handle: { done: Promise<{ kind: string; message?: string }> }) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			handle.done,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("timed out waiting for worker outcome")), 8000);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

test("adapter consumes structured collision reports on early exit through both launch paths", async () => {
	const { rmSync } = await import("node:fs");
	const { RpcWorkerAdapter } = await import("../src/worker.ts");
	for (const isolateProcess of [false, true]) {
		const scenario = await setupFakeWorkerScenario({
			report: "collision",
			conflicts: [{ name: "search", entries: ["/entries/a.ts", "/entries/b.ts"] }],
			exitCode: 1,
		});
		try {
			const adapter = new RpcWorkerAdapter({
				isolateProcess,
				workerEntry: scenario.workerEntry,
				sdkEntry: scenario.sdkEntry,
				pollMs: 20,
			});
			const outcome = await awaitDone(adapter.launch(scenario.spec, {
				onActivity() {},
			}));
			assert.equal(outcome.kind, "failed");
			assert.match(outcome.message ?? "", /collision/);
			assert.match(outcome.message ?? "", /search/);
			assert.match(outcome.message ?? "", /\/entries\/a\.ts/);
			assert.match(outcome.message ?? "", /\/entries\/b\.ts/);
			assert.equal("unavailableEntries" in outcome, false);
		} finally {
			rmSync(scenario.dir, { recursive: true, force: true });
		}
	}
});

test("adapter prefers a valid load failure report over stderr diagnostics", async () => {
	const { rmSync } = await import("node:fs");
	const { RpcWorkerAdapter } = await import("../src/worker.ts");
	const scenario = await setupFakeWorkerScenario({
		report: "load_failure",
		message: "/selected/hook.mjs: Failed to load extension: selected hook threw during import",
		stderr: "generic stderr noise",
		exitCode: 1,
	});
	try {
		const adapter = new RpcWorkerAdapter({
			isolateProcess: false,
			workerEntry: scenario.workerEntry,
			sdkEntry: scenario.sdkEntry,
			pollMs: 20,
		});
		const outcome = await awaitDone(adapter.launch(scenario.spec, { onActivity() {} }));
		assert.equal(outcome.kind, "failed");
		assert.equal(outcome.message, "Worker failed to start (model fixture/fixture-model): /selected/hook.mjs: Failed to load extension: selected hook threw during import");
		assert.doesNotMatch(outcome.message ?? "", /generic stderr noise/);
	} finally {
		rmSync(scenario.dir, { recursive: true, force: true });
	}
});

test("adapter reports the actual cause of a non-extension load failure report", async () => {
	const { rmSync } = await import("node:fs");
	const { RpcWorkerAdapter } = await import("../src/worker.ts");
	const actualCause = "Configured worker model fixture/missing-model is not in the worker model registry.";
	const scenario = await setupFakeWorkerScenario({
		report: "load_failure",
		message: actualCause,
		stderr: "generic stderr noise",
		exitCode: 1,
	});
	try {
		const adapter = new RpcWorkerAdapter({
			isolateProcess: false,
			workerEntry: scenario.workerEntry,
			sdkEntry: scenario.sdkEntry,
			pollMs: 20,
		});
		const outcome = await awaitDone(adapter.launch(scenario.spec, { onActivity() {} }));
		assert.equal(outcome.kind, "failed");
		assert.equal(outcome.message, `Worker failed to start (model fixture/fixture-model): ${actualCause}`);
		assert.doesNotMatch(outcome.message ?? "", /selected extension failed to load/i);
		assert.doesNotMatch(outcome.message ?? "", /generic stderr noise/);
	} finally {
		rmSync(scenario.dir, { recursive: true, force: true });
	}
});

test("adapter ignores a report with the wrong token and falls back to stderr diagnostics", async () => {
	const { rmSync } = await import("node:fs");
	const { RpcWorkerAdapter } = await import("../src/worker.ts");
	const scenario = await setupFakeWorkerScenario({
		report: "wrong_token",
		conflicts: [{ name: "search", entries: ["/entries/a.ts", "/entries/b.ts"] }],
		stderr: "early startup diagnostic",
		exitCode: 1,
	});
	try {
		const adapter = new RpcWorkerAdapter({
			isolateProcess: false,
			workerEntry: scenario.workerEntry,
			sdkEntry: scenario.sdkEntry,
			pollMs: 20,
		});
		const outcome = await awaitDone(adapter.launch(scenario.spec, { onActivity() {} }));
		assert.equal(outcome.kind, "failed");
		assert.match(outcome.message ?? "", /early startup diagnostic/);
		assert.doesNotMatch(outcome.message ?? "", /collision/);
		assert.doesNotMatch(outcome.message ?? "", /\/entries\/a\.ts/);
	} finally {
		rmSync(scenario.dir, { recursive: true, force: true });
	}
});

test("adapter requires both the success report and tool marker before prompting", async () => {
	const { existsSync, rmSync } = await import("node:fs");
	const { RpcWorkerAdapter } = await import("../src/worker.ts");
	for (const [label, config, expected] of [
		["missing report", { marker: true }, /Missing extension startup report/],
		["missing marker", { report: "success" }, /ENOENT|Invalid worker/],
	] as const) {
		const scenario = await setupFakeWorkerScenario({ ...config, checkEnv: true });
		try {
			const adapter = new RpcWorkerAdapter({
				isolateProcess: false,
				workerEntry: scenario.workerEntry,
				sdkEntry: scenario.sdkEntry,
				pollMs: 20,
			});
			const outcome = await awaitDone(adapter.launch(scenario.spec, { onActivity() {} }));
			assert.equal(outcome.kind, "failed", label);
			assert.match(outcome.message ?? "", expected, label);
			assert.equal(existsSync(scenario.promptMarker), false, `${label} must not prompt`);
		} finally {
			rmSync(scenario.dir, { recursive: true, force: true });
		}
	}
});

test("adapter passes the flattened manifest and worker environment, then prompts after readiness", async () => {
	const { existsSync, readFileSync, rmSync } = await import("node:fs");
	const { RpcWorkerAdapter } = await import("../src/worker.ts");
	const scenario = await setupFakeWorkerScenario({
		report: "success",
		marker: true,
		checkEnv: true,
		expectedManifest: {},
	});
	try {
		// Fill expected manifest fields using the same scenario values.
		const { writeFileSync } = await import("node:fs");
		const configPath = `${scenario.cwd}/fake-worker.json`;
		const config = JSON.parse(readFileSync(configPath, "utf8"));
		config.expectedManifest = {
			cwd: scenario.spec.cwd,
			agentDir: scenario.spec.agentDir,
			sessionDir: scenario.spec.sessionDir,
			sessionFile: scenario.spec.sessionFile,
			projectTrusted: scenario.spec.projectTrusted,
			sdkEntry: scenario.sdkEntry,
			access: scenario.spec.loadout.access,
			entries: scenario.spec.loadout.entries,
			sources: scenario.spec.loadout.sources,
			missing: scenario.spec.loadout.missing,
			expected: { provider: scenario.spec.provider, modelId: scenario.spec.modelId, thinking: scenario.spec.thinking },
		};
		writeFileSync(configPath, JSON.stringify(config));
		const adapter = new RpcWorkerAdapter({
			isolateProcess: true,
			workerEntry: scenario.workerEntry,
			sdkEntry: scenario.sdkEntry,
			pollMs: 20,
		});
		const outcome = await awaitDone(adapter.launch(scenario.spec, { onActivity() {} }));
		assert.equal(outcome.kind, "failed");
		assert.match(outcome.message ?? "", /handled without starting/);
		assert.equal(existsSync(scenario.promptMarker), true, "worker should be prompted only after verified startup");
		assert.match(readFileSync(scenario.promptMarker, "utf8"), /inspect this/);
	} finally {
		rmSync(scenario.dir, { recursive: true, force: true });
	}
});

test("adapter uses a valid failure report from startup verification and does not prompt", async () => {
	const { existsSync, rmSync } = await import("node:fs");
	const { RpcWorkerAdapter } = await import("../src/worker.ts");
	const scenario = await setupFakeWorkerScenario({
		report: "collision",
		conflicts: [{ name: "lookup", entries: ["/fixtures/first.mjs", "/fixtures/second.mjs"] }],
	});
	try {
		const adapter = new RpcWorkerAdapter({
			isolateProcess: false,
			workerEntry: scenario.workerEntry,
			sdkEntry: scenario.sdkEntry,
			pollMs: 20,
		});
		const outcome = await awaitDone(adapter.launch(scenario.spec, { onActivity() {} }));
		assert.equal(outcome.kind, "failed");
		assert.match(outcome.message ?? "", /collision/);
		assert.match(outcome.message ?? "", /lookup/);
		assert.match(outcome.message ?? "", /\/fixtures\/first\.mjs/);
		assert.match(outcome.message ?? "", /\/fixtures\/second\.mjs/);
		assert.equal(existsSync(scenario.promptMarker), false);
	} finally {
		rmSync(scenario.dir, { recursive: true, force: true });
	}
});
