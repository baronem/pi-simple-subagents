import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_ACTIVE_WORKERS, PRESET_TOOLS, buildWorkerArgs, type WorkerCliSpec } from "../src/presets.ts";

test("preset tool lists match the brief exactly", () => {
	assert.equal(MAX_ACTIVE_WORKERS, 3);
	assert.deepEqual(PRESET_TOOLS.scout, ["read", "grep", "find", "ls"]);
	assert.deepEqual(PRESET_TOOLS.research, ["read", "grep", "find", "ls", "websearch", "webfetch"]);
	assert.deepEqual(PRESET_TOOLS.edit, ["read", "grep", "find", "ls", "write", "edit"]);
	assert.deepEqual(PRESET_TOOLS.full, [
		"read",
		"bash",
		"edit",
		"write",
		"websearch",
		"webfetch",
		"codemode",
		"mcp__*",
	]);
});

function spec(overrides: Partial<WorkerCliSpec>): WorkerCliSpec {
	return {
		type: "scout",
		cwd: "/work",
		agentDir: "/agent",
		sessionDir: "/sessions",
		sessionFile: "/sessions/worker.jsonl",
		projectTrusted: true,
		thinking: "low",
		...overrides,
	};
}

test("scout worker args: no extensions, no MCP, explicit session and allowlist", () => {
	const args = buildWorkerArgs(spec({}));
	assert.ok(args.includes("--no-extensions"));
	assert.ok(args.includes("--no-mcp"));
	assert.equal(args[args.indexOf("--session") + 1], "/sessions/worker.jsonl");
	assert.equal(args[args.indexOf("--agent-dir") + 1], "/agent");
	assert.equal(args[args.indexOf("--session-dir") + 1], "/sessions");
	assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls");
	assert.ok(args.includes("--approve"));
	assert.equal(args[args.indexOf("--thinking") + 1], "low");
	assert.ok(!args.includes("builtin:mcp"));
	assert.ok(!args.includes("builtin:codemode"));
});

test("untrusted projects get --no-approve and offline is forwarded when set", () => {
	const args = buildWorkerArgs(spec({ projectTrusted: false, offline: true }));
	assert.ok(args.includes("--no-approve"));
	assert.ok(!args.includes("--approve"));
	assert.ok(args.includes("--offline"));
});

test("research loads only the resolved web-tools entry explicitly", () => {
	const args = buildWorkerArgs(spec({ type: "research", webToolsEntry: "/pkg/index.ts" }));
	assert.equal(args[args.indexOf("-e") + 1], "/pkg/index.ts");
	assert.ok(args.includes("--no-mcp"));
	assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls,websearch,webfetch");
});

test("full loads bundled codemode and MCP without --no-mcp", () => {
	const args = buildWorkerArgs(spec({ type: "full", webToolsEntry: "/pkg/index.ts" }));
	assert.ok(!args.includes("--no-mcp"));
	assert.ok(args.includes("builtin:codemode"));
	assert.ok(args.includes("builtin:mcp"));
	assert.ok(args.includes("-e") && args.includes("/pkg/index.ts"));
	const tools = args[args.indexOf("--tools") + 1];
	assert.ok(tools.includes("codemode"));
	assert.ok(tools.includes("mcp__*"));
	assert.ok(tools.includes("bash"));
});
