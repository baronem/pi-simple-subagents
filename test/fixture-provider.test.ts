import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseSubagentToolResult, startFixtureProvider } from "./fixtures/fixture-provider.mts";

test("subagent parser distinguishes missing, expected rejection, pending result, and unexpected responses", () => {
	assert.deepEqual(parseSubagentToolResult("start", undefined), { status: "missing", action: "start" });

	const startLine = JSON.stringify({ jobs: [{ jobId: "job-1", name: "Fixture scout", state: "running" }] });
	const guidance = "You can end your turn now; completion notices will wake you.";
	const parsed = parseSubagentToolResult("start", `${startLine}\n${guidance}`);
	assert.equal(parsed.status, "ok");
	if (parsed.status !== "ok") return;
	assert.deepEqual(parsed.payload.jobs, [{ jobId: "job-1", name: "Fixture scout", state: "running" }]);
	assert.equal(parsed.guidance, guidance);

	const structuredRejection = parseSubagentToolResult(
		"start",
		JSON.stringify({ code: "invalid_input", message: "Unknown model alias" }),
		{ expectRejection: true, rejectionCode: "invalid_input" },
	);
	assert.equal(structuredRejection.status, "rejected");
	assert.equal(structuredRejection.status === "rejected" ? structuredRejection.code : undefined, "invalid_input");

	const unexpectedError = parseSubagentToolResult("start", JSON.stringify({ code: "invalid_input", message: "Unknown model alias" }));
	assert.equal(unexpectedError.status, "unexpected");

	const wireValidation = "Invalid subagent arguments at /jobs/1: expected object";
	assert.equal(parseSubagentToolResult("start", wireValidation).status, "unexpected");
	const expectedWireValidation = parseSubagentToolResult("start", wireValidation, {
		expectRejection: true,
		rejectionCode: "invalid_input",
		allowUnstructuredRejection: true,
	});
	assert.equal(expectedWireValidation.status, "rejected");

	const notReady = parseSubagentToolResult("result", JSON.stringify({ code: "result_not_ready", message: "Not saved yet" }));
	assert.equal(notReady.status, "not_ready");

	const successWhenRejected = parseSubagentToolResult("start", startLine, { expectRejection: true, rejectionCode: "at_capacity" });
	assert.equal(successWhenRejected.status, "unexpected");
	assert.match(successWhenRejected.status === "unexpected" ? successWhenRejected.reason : "", /expected a rejection/);
});

test("subagent parser surfaces malformed JSON and wrong start payloads with bounded actual text", () => {
	const malformed = parseSubagentToolResult("start", '{"jobs":[');
	assert.equal(malformed.status, "unexpected");
	if (malformed.status !== "unexpected") return;
	assert.match(malformed.expected, /jobs/);
	assert.match(malformed.actual, /jobs/);

	const wrongShape = parseSubagentToolResult("start", JSON.stringify({ jobs: [{ unexpected: true }], padding: "x".repeat(1000) }));
	assert.equal(wrongShape.status, "unexpected");
	if (wrongShape.status !== "unexpected") return;
	assert.match(wrongShape.reason, /jobId/);
	assert.ok(wrongShape.actual.length < 450, `actual excerpt too long: ${wrongShape.actual.length}`);
	assert.match(wrongShape.actual, /chars total/);

	const statusWithTrailing = parseSubagentToolResult(
		"status",
		`${JSON.stringify({ capacity: {}, active: [], unread: [] })}\nunexpected extra`,
	);
	assert.equal(statusWithTrailing.status, "unexpected");
	assert.match(statusWithTrailing.status === "unexpected" ? statusWithTrailing.reason : "", /trailing/);

	const badResult = parseSubagentToolResult("result", JSON.stringify({ jobId: "j", outcome: "completed" }));
	assert.equal(badResult.status, "unexpected");
});

test("wrong tool response fails HTTP and reaches both fixture error channels", async () => {
	const root = await mkdtemp(join(tmpdir(), "pss-fixture-failure-"));
	const errorFile = join(root, "fixture-error.json");
	const provider = await startFixtureProvider({
		scenario: "deliberate-wrong-start",
		errorFile,
		fault: "wrong-start-result",
	});
	try {
		const body = {
			model: "fixture-model",
			stream: false,
			tools: [
				{ type: "function", function: { name: "subagent", parameters: { type: "object" } } },
			],
			messages: [
				{ role: "user", content: "delegate-primary type=scout context=fresh task=echo-tools" },
				{
					role: "assistant",
					content: null,
					tool_calls: [
						{
							id: "call-1",
							type: "function",
							function: { name: "subagent", arguments: JSON.stringify({ action: "start", jobs: [] }) },
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "call-1",
					content: `${JSON.stringify({ jobs: [{ jobId: "j1", name: "Fixture scout", state: "running" }] })}\nGuidance`,
				},
			],
		};
		const response = await fetch(`http://127.0.0.1:${provider.port}/v1/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(5000),
		});
		assert.equal(response.status, 400);
		const payload = (await response.json()) as { error: { message: string; expected: string; actual: string } };
		assert.match(payload.error.message, /scenario=deliberate-wrong-start/);
		assert.match(payload.error.message, /action=start/);
		assert.match(payload.error.expected, /jobs/);
		assert.match(payload.error.actual, /injected wrong-start-result fault/);

		assert.ok(provider.error);
		assert.equal(provider.error.scenario, "deliberate-wrong-start");
		assert.equal(provider.error.action, "start");
		assert.equal(provider.error.kind, "unexpected_response");
		assert.throws(() => provider.assertHealthy(), /scenario=deliberate-wrong-start/);

		const persistedError = JSON.parse(await readFile(errorFile, "utf8"));
		assert.deepEqual(persistedError, provider.error);
		assert.equal(provider.requests.length, 1);
	} finally {
		await provider.close();
		await rm(root, { recursive: true, force: true });
	}
});
