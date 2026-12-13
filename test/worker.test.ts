import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { test } from "node:test";
import { assistantText, classifyWorkerResult, isModelUnavailableFailure, resolvePiCliPath } from "../src/worker.ts";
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

test("isModelUnavailableFailure matches only unavailable provider/model failures", () => {
	assert.equal(isModelUnavailableFailure('Unknown provider "nope". Use --list-models'), true);
	assert.equal(isModelUnavailableFailure("Model not found: fixture/ghost"), true);
	assert.equal(isModelUnavailableFailure("expected model a/b but Pi selected no model"), false);
	assert.equal(isModelUnavailableFailure("provider rate limit exceeded"), false);
	assert.equal(isModelUnavailableFailure("Stream ended without finish_reason"), false);
	assert.equal(isModelUnavailableFailure(""), false);
});
