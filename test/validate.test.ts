import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareSubagentArguments, type SubagentArgs } from "../src/tool-schema.ts";
import { parseToolInput } from "../src/validate.ts";
import { CONTEXT_MODES, ToolError, WORKER_TYPES } from "../src/types.ts";

const job = { name: "Trace cache", task: "Find it.", type: "scout", context: "fresh" } as const;
const batch = (...jobs: NonNullable<SubagentArgs["jobs"]>) => ({ action: "start" as const, jobs });

test("preparation preserves valid input by identity; parsing normalizes jobs in order", () => {
	const raw = batch({ ...job, name: "  Trace cache ", task: " Find it. " }, { ...job, type: "edit" });
	assert.equal(prepareSubagentArguments(raw), raw);
	assert.deepEqual(parseToolInput(raw), batch(job, { ...job, type: "edit" }));
	for (const type of WORKER_TYPES) {
		for (const context of CONTEXT_MODES) {
			const args = batch({ ...job, type, context });
			assert.equal(prepareSubagentArguments(args), args);
			assert.deepEqual(parseToolInput(args), args);
		}
	}
});

test("malformed root, jobs, and fields fail preparation without coercion", () => {
	for (const raw of [null, "start", [], {}, { action: "wait" }, { action: "toString" },
		{ action: "__proto__" }, { action: "constructor" }, { action: "cancel", jobId: 42 },
		{ action: "result", jobId: "" }, { action: "result", name: "x" }, { action: "start", ...job },
		...[job, [], Array(6).fill(job), [job, null], [{ name: "incomplete" }],
			...Object.entries({ name: "", task: "", type: "boss", context: "sticky", action: "start" })
				.map(([key, value]) => [job, { ...job, [key]: value }]),
		].map((jobs) => ({ action: "start", jobs }))]) {
		assert.throws(() => prepareSubagentArguments(raw), (error: unknown) =>
			error instanceof Error && !(error instanceof ToolError) && /Invalid subagent arguments/.test(error.message));
	}
});

test("status, result and cancel normalize valid action inputs", () => {
	assert.deepEqual(parseToolInput({ action: "status" }), { action: "status" });
	assert.deepEqual(parseToolInput({ action: "result", jobId: "abc" }), { action: "result", jobId: "abc" });
	assert.deepEqual(parseToolInput({ action: "cancel", jobId: " abc " }), { action: "cancel", jobId: "abc" });
});

test("missing or conflicting action fields are coded errors", () => {
	for (const input of [
		{ action: "start" }, { action: "start", jobs: [job], jobId: "x" },
		{ action: "status", jobId: "abc" }, { action: "status", jobs: [job] },
		{ action: "result" }, { action: "result", jobId: "abc", jobs: [job] },
		{ action: "cancel", jobId: "  " }, { action: "cancel", jobId: "abc", jobs: [job] },
	] satisfies SubagentArgs[]) {
		assert.throws(() => parseToolInput(prepareSubagentArguments(input)), { code: "invalid_input" });
	}
});

test("whitespace-only job fields have indexed semantic diagnostics", () => {
	for (const key of ["name", "task"]) {
		assert.throws(() => parseToolInput(batch(job, { ...job, [key]: " " })), {
			code: "invalid_input", message: new RegExp(`jobs\\[1\\].*${key}`),
		});
	}
});
