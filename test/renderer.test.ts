import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import simpleSubagents from "../index.ts";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
type RenderCall = NonNullable<Tool["renderCall"]>;
type RenderResult = NonNullable<Tool["renderResult"]>;

async function renderers() {
	let tool: Tool | undefined;
	let start: (() => Promise<void>) | undefined;
	simpleSubagents({
		registerTool: (definition: Tool) => { tool = definition; },
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => {
			if (event === "session_start") {
				start = () => handler({ type: event }, {
					mode: "rpc",
					hasUI: false,
					modelRegistry: { find: () => ({ reasoning: false }) },
					sessionManager: {
						getSessionDir: () => "/unused",
						getSessionFile: () => "/unused/session.jsonl",
						getSessionId: () => "renderer-test",
					},
				});
			}
			return () => {};
		},
	} as unknown as ExtensionAPI);
	assert.ok(start);
	const agentDir = await mkdtemp(join(tmpdir(), "pss-render-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PI_CODING_AGENT_DIR = agentDir;
		await mkdir(join(agentDir, "pi-simple-subagents"));
		await writeFile(join(agentDir, "pi-simple-subagents", "settings.json"), JSON.stringify({
			maxActiveWorkers: 5,
			models: { quick: { model: "fixture/model", thinking: "off", description: "Fixture" } },
		}));
		await start();
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(agentDir, { recursive: true, force: true });
	}
	const renderCall = tool?.renderCall;
	const renderResult = tool?.renderResult;
	assert.ok(renderCall);
	assert.ok(renderResult);
	const theme = { bold: (text: string) => text, fg: (_color: string, text: string) => text } as Parameters<RenderCall>[1];
	const lines = (component: ReturnType<RenderCall>) => component.render(512).map((line) => line.trimEnd()).join("\n");
	return {
		call: (args: unknown, expanded: boolean) =>
			lines(renderCall(args, theme, { args, expanded } as Parameters<RenderCall>[2])),
		result: (text: string | string[], expanded: boolean, isError = false) => lines(renderResult(
			{ content: (typeof text === "string" ? [text] : text).map((text) => ({ type: "text", text })), details: undefined },
			{ expanded, isPartial: false }, theme, { expanded, isError } as Parameters<RenderResult>[3],
		)),
	};
}

test("subagent call expansion shows the original name and the whole multiline task", async () => {
	const { call } = await renderers();
	const name = `long-name-${"x".repeat(150)}-end`;
	const job = { model: "quick", access: { write: ["**"] }, context: "fresh", name, task: "First step\n\n  Indented step\nFinal step" };
	const args = { action: "start", jobs: [job, job] };
	assert.equal(call(args, false), "subagent start · 2 jobs");
	const expanded = call(args, true);
	assert.ok(expanded.includes(name));
	assert.ok(expanded.includes(JSON.stringify(job.task)));
});

test("subagent result expansion shows full start, cancel, and status payloads", async () => {
	const { result } = await renderers();
	const start = { jobId: "job", name: "worker", state: "running" };
	const cancel = { ...start, state: "cancelling" };
	const status = {
		capacity: { limit: 5, occupied: 1, available: 4 },
		active: [{ ...start, activity: { phase: "tool", tool: "read", elapsedSeconds: 9 } }],
		unread: [{ jobId: "older", name: "finished worker", outcome: "completed" }],
	};
	const batch = { jobs: [start, { ...start, jobId: "other" }] };
	const guidance = "You can end your turn now; completion notices will wake you.";
	const startContent = [JSON.stringify(batch), guidance];
	assert.equal(result(startContent, false), "✓ 2 jobs accepted");
	assert.equal(result(startContent, true), `${JSON.stringify(batch, null, 2)}\n${guidance}`);
	assert.equal(result(JSON.stringify(cancel), false), "✓ worker (job) cancelling");
	assert.equal(result(JSON.stringify(status), false), "workers 1/5 active, 1 unread");
	assert.equal(result(JSON.stringify({ ...status, capacity: { limit: 20, occupied: 15, available: 5 } }), false), "workers 15/20 active, 1 unread");
	assert.equal(result(JSON.stringify({ ...status, capacity: {} }), false), "workers 1 active, 1 unread");
	for (const payload of [cancel, status]) {
		assert.deepEqual(JSON.parse(result(JSON.stringify(payload), true)), payload);
	}
});

test("subagent result expansion preserves complete answers and errors as plain text", async () => {
	const { result } = await renderers();
	const message = `${"x".repeat(150)}\n\n  Plain **text**\nLast line`;
	const metadata = { jobId: "job", name: "worker", outcome: "completed", finishedAt: "2026-01-01T00:00:00Z" };
	const answer = JSON.stringify({ ...metadata, message });
	assert.equal(result(answer, false), `✓ worker (completed) ${"x".repeat(90)}…`);
	assert.equal(result(answer, true), `${JSON.stringify(metadata, null, 2)}\n\nmessage:\n${message}`);
	const error = { code: "invalid_input", message: "First error line\nFinal error line" };
	assert.equal(result(JSON.stringify(error), true, true), '{\n  "code": "invalid_input"\n}\n\nmessage:\nFirst error line\nFinal error line');
	assert.equal(result(JSON.stringify(error), false, true), "invalid_input: First error line\nFinal error line");
	assert.equal(result("Raw Pi error\nMore detail", true, true), "Raw Pi error\nMore detail");
	assert.equal(result("Raw Pi error", false, true), "Raw Pi error");
});
