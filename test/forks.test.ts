import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { createWorkerFork, findSafeLeafBeforeToolCall, type ForkDeps } from "../src/forks.ts";

const deps: ForkDeps = {
	createManager: (cwd, sessionDir, options) => SessionManager.create(cwd, sessionDir, options),
	openManager: (path, sessionDir) => SessionManager.open(path, sessionDir),
};

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

async function makeParent(): Promise<{ dir: string; cwd: string; sessionDir: string; manager: SessionManager; file: string }> {
	const dir = await mkdtemp(join(tmpdir(), "pss-forks-"));
	const cwd = join(dir, "checkout");
	const sessionDir = join(dir, "sessions");
	await mkdir(cwd, { recursive: true });
	await mkdir(sessionDir, { recursive: true });
	const manager = SessionManager.create(cwd, sessionDir);
	manager.appendMessage({ role: "user", content: "earlier marker request", timestamp: Date.now() });
	const file = manager.getSessionFile()!;
	assert.ok(existsSync(file), "parent session file should be flushed after a user message");
	return { dir, cwd, sessionDir, manager, file };
}

test("fresh fork: own file, parent link, SUBAGENT name, no history, no synthetic turn", async () => {
	const { dir, cwd, sessionDir, manager, file } = await makeParent();
	try {
		const fork = createWorkerFork(deps, {
			cwd,
			sessionDir,
			parentSessionFile: file,
			name: "Trace cache",
			context: "fresh",
			toolCallId: "call-launch",
			branch: manager.getBranch(),
		});
		assert.ok(existsSync(fork.sessionFile));
		assert.notEqual(fork.sessionFile, file);
		assert.notEqual(fork.sessionId, manager.getSessionId());

		const lines = readFileSync(fork.sessionFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
		assert.equal(lines[0].type, "session");
		assert.equal(lines[0].parentSession, file);
		assert.equal(lines[0].id, fork.sessionId);

		const listed = await SessionManager.list(cwd, sessionDir);
		const info = listed.find((s) => s.id === fork.sessionId);
		assert.equal(info?.name, "SUBAGENT: Trace cache");

		const opened = SessionManager.open(fork.sessionFile, sessionDir);
		const messages = opened.getEntries().filter((e) => e.type === "message");
		assert.equal(messages.length, 0, "fresh fork must not contain a synthetic message");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("inherit fork: history before the launch tool call, without the incomplete batch", async () => {
	const { dir, cwd, sessionDir, manager, file } = await makeParent();
	try {
		// The still-running launch call, as Pi records it before tool execution.
		manager.appendMessage({
			role: "assistant",
			content: [
				{ type: "toolCall", id: "call-launch", name: "subagent", arguments: { action: "start" } },
			],
			api: "openai-completions",
			provider: "fixture",
			model: "fixture-model",
			usage,
			stopReason: "toolUse",
			timestamp: Date.now(),
		} as never);
		const parentBefore = readFileSync(file, "utf8");

		const fork = createWorkerFork(deps, {
			cwd,
			sessionDir,
			parentSessionFile: file,
			name: "Inherited task",
			context: "inherit",
			toolCallId: "call-launch",
			branch: manager.getBranch(),
		});
		assert.ok(existsSync(fork.sessionFile));
		const text = readFileSync(fork.sessionFile, "utf8");
		assert.ok(text.includes("earlier marker request"), "inherited fork keeps earlier turns");
		assert.ok(!text.includes("call-launch"), "inherited fork must not contain the incomplete launch batch");

		const listed = await SessionManager.list(cwd, sessionDir);
		assert.equal(listed.find((s) => s.id === fork.sessionId)?.name, "SUBAGENT: Inherited task");
		assert.equal(readFileSync(file, "utf8"), parentBefore, "primary session file is unchanged");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("findSafeLeafBeforeToolCall walks back over trailing tool-call assistant messages when not found", () => {
	const branch = [
		{ type: "message", id: "u1", parentId: null, timestamp: "", message: { role: "user", content: "hi", timestamp: 0 } },
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: "",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "other", name: "read", arguments: {} }],
				timestamp: 0,
			},
		},
	] as unknown as SessionEntry[];
	assert.equal(findSafeLeafBeforeToolCall(branch, "missing"), "u1");
	assert.equal(findSafeLeafBeforeToolCall(branch, "other"), "u1");
});
