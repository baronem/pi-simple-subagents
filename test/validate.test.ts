import assert from "node:assert/strict";
import { test } from "node:test";
import { parseToolInput } from "../src/validate.ts";
import { ToolError } from "../src/types.ts";

function invalidCode(input: unknown): string {
	try {
		parseToolInput(input);
	} catch (error) {
		assert.ok(error instanceof ToolError, `expected ToolError, got ${String(error)}`);
		return error.code;
	}
	throw new Error("expected parseToolInput to throw");
}

test("start parses with all required fields", () => {
	assert.deepEqual(
		parseToolInput({
			action: "start",
			name: "  Trace cache ",
			task: "Find it.",
			type: "scout",
			context: "fresh",
		}),
		{ action: "start", name: "Trace cache", task: "Find it.", type: "scout", context: "fresh" },
	);
});

test("status needs no fields", () => {
	assert.deepEqual(parseToolInput({ action: "status" }), { action: "status" });
});

test("result and cancel require jobId", () => {
	assert.deepEqual(parseToolInput({ action: "result", jobId: "abc" }), { action: "result", jobId: "abc" });
	assert.deepEqual(parseToolInput({ action: "cancel", jobId: " abc " }), { action: "cancel", jobId: "abc" });
	assert.equal(invalidCode({ action: "result" }), "invalid_input");
	assert.equal(invalidCode({ action: "cancel", jobId: "  " }), "invalid_input");
	assert.equal(invalidCode({ action: "cancel", jobId: 42 }), "invalid_input");
});

test("unknown or missing action is invalid_input", () => {
	assert.equal(invalidCode({}), "invalid_input");
	assert.equal(invalidCode({ action: "wait" }), "invalid_input");
	assert.equal(invalidCode(null), "invalid_input");
	assert.equal(invalidCode("start"), "invalid_input");
});

test("start validates type and context enums", () => {
	const base = { action: "start", name: "n", task: "t", context: "fresh" };
	assert.equal(invalidCode({ ...base, type: "boss" }), "invalid_input");
	assert.equal(invalidCode({ ...base }), "invalid_input");
	for (const type of ["scout", "research", "edit", "full"] as const) {
		assert.equal(parseToolInput({ ...base, type }).action, "start");
	}
	assert.equal(
		invalidCode({ action: "start", name: "n", task: "t", type: "scout", context: "sticky" }),
		"invalid_input",
	);
	assert.equal(
		parseToolInput({ action: "start", name: "n", task: "t", type: "edit", context: "inherit" }).action,
		"start",
	);
});

test("start requires non-empty name and task", () => {
	assert.equal(
		invalidCode({ action: "start", name: "", task: "t", type: "scout", context: "fresh" }),
		"invalid_input",
	);
	assert.equal(
		invalidCode({ action: "start", name: "n", task: "   ", type: "scout", context: "fresh" }),
		"invalid_input",
	);
});

test("extra fields for the action are invalid_input", () => {
	assert.equal(invalidCode({ action: "status", jobId: "abc" }), "invalid_input");
	assert.equal(invalidCode({ action: "result", jobId: "abc", name: "x" }), "invalid_input");
	assert.equal(
		invalidCode({ action: "start", name: "n", task: "t", type: "scout", context: "fresh", jobId: "x" }),
		"invalid_input",
	);
	assert.equal(invalidCode({ action: "cancel", jobId: "abc", type: "scout" }), "invalid_input");
});

test("inherited property names are not valid actions", () => {
	assert.equal(invalidCode({ action: "toString" }), "invalid_input");
	assert.equal(invalidCode({ action: "__proto__" }), "invalid_input");
	assert.equal(invalidCode({ action: "constructor" }), "invalid_input");
});
