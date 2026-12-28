/**
 * Deterministic OpenAI-compatible fixture provider for RPC integration tests.
 * Scripts responses from conversation markers so primary and worker sessions
 * behave predictably without real models or credentials. Every request is
 * logged (model, declared tools, reasoning effort, full text) for assertions.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface LoggedRequest {
	model: string;
	tools: string[];
	grepDescription?: string;
	subagentParameters?: AnyMessage;
	toolResults: string[];
	reasoningEffort: string | undefined;
	text: string;
}

type AnyMessage = Record<string, any>;

function contentText(message: AnyMessage): string {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => (part && typeof part === "object" ? String(part.text ?? part.content ?? "") : String(part ?? "")))
			.join("");
	}
	return "";
}

function toolResultTexts(messages: AnyMessage[]): string[] {
	return messages.filter((m) => m.role === "tool").map((m) => contentText(m));
}

function tryParseJson(text: string): any {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

interface SubagentCall {
	action: string;
	args: AnyMessage;
	result: any;
}

function subagentCalls(messages: AnyMessage[]): SubagentCall[] {
	const calls: SubagentCall[] = [];
	const resultsById = new Map<string, string>();
	for (const message of messages) {
		if (message.role === "tool" && message.tool_call_id) resultsById.set(message.tool_call_id, contentText(message));
	}
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const call of message.tool_calls ?? []) {
			const name = call?.function?.name;
			if (name !== "subagent") continue;
			const args = tryParseJson(call.function?.arguments ?? "{}") ?? {};
			const resultText = resultsById.get(call.id);
			calls.push({
				action: String(args.action ?? ""),
				args,
				result: resultText !== undefined ? tryParseJson(resultText) : undefined,
			});
		}
	}
	return calls;
}

function textReply(reply: string) {
	return { reply, tool: undefined as undefined };
}
function toolReply(name: string, args: Record<string, unknown>) {
	return { reply: "", tool: { name, args } };
}

function workerReply(body: AnyMessage, messages: AnyMessage[], tools: string[], allText: string) {
	const lastUser = [...messages].reverse().find((m) => m.role === "user") ?? {};
	const delegated = contentText(lastUser);
	const results = toolResultTexts(messages);
	const hasResult = results.length > 0;
	const lastResult = hasResult ? results[results.length - 1]! : "";
	const effort = (value: unknown) => (typeof value === "string" ? value : "-");

	const scopeScript = /^scope-tools (.+)$/m.exec(delegated);
	if (scopeScript) {
		const calls = JSON.parse(scopeScript[1]!) as [string, Record<string, unknown>][];
		const next = calls[results.length];
		return next ? toolReply(...next) : textReply(JSON.stringify(results));
	}
	if (delegated.includes("echo-tools")) {
		return textReply(`TOOLS=${tools.join(",")} MODEL=${body.model} EFFORT=${effort(body.reasoning_effort)}`);
	}
	if (delegated.includes("slash-check")) {
		const task = delegated.replace(/^Delegated task:\n/, "");
		return textReply(`SLASH_SAW:${task}`);
	}
	if (delegated.includes("read-fixture")) {
		if (!hasResult) return toolReply("read", { path: "fixture.txt" });
		return textReply(`READ:${lastResult.split("\n")[0]}`);
	}
	if (delegated.includes("write-fixture")) {
		if (!hasResult) return toolReply("write", { path: "written.txt", content: "fixture wrote this\n" });
		return textReply("WROTE");
	}
	if (delegated.includes("edit-fixture")) {
		if (!hasResult)
			return toolReply("edit", {
				path: "fixture.txt",
				edits: [{ oldText: "alpha", newText: "beta" }],
			});
		return textReply("EDITED");
	}
	if (delegated.includes("bash-gate")) {
		if (!hasResult) return toolReply("bash", { command: "sleep 45" });
		return textReply("BASH_DONE");
	}
	if (delegated.includes("bash-echo")) {
		if (!hasResult) return toolReply("bash", { command: "echo bash-hello" });
		return textReply(`BASH:${lastResult.trim()}`);
	}
	if (delegated.includes("call-mcp")) {
		if (!hasResult) return toolReply("mcp__fixture__ping", {});
		return textReply(`MCP:${lastResult.slice(0, 200)}`);
	}
	if (delegated.includes("codemode-mcp")) {
		if (!hasResult) return toolReply("codemode", { code: "return await tools.mcp__fixture__ping({})" });
		return textReply(`CODEMODE_MCP:${lastResult.slice(0, 300)}`);
	}
	if (delegated.includes("codemode-ls")) {
		if (!hasResult) return toolReply("codemode", { code: 'return await tools.ls({ path: "." })' });
		return textReply(`CODEMODE_LS:${lastResult.slice(0, 300)}`);
	}
	if (delegated.includes("web-validation")) {
		// webfetch to a refused loopback port reaches the real tool and fails fast;
		// websearch declaration is asserted via echo-tools (a live search would be slow/flaky).
		if (!hasResult) return toolReply("webfetch", { url: "http://127.0.0.1:9/nope" });
		return textReply(`WEB:${lastResult.slice(0, 160)}`);
	}
	return textReply(`WORKER_OK:${delegated.slice(0, 120)}`);
}

function primaryReply(body: AnyMessage, messages: AnyMessage[], tools: string[], allText: string) {
	const effort = (value: unknown) => (typeof value === "string" ? value : "-");
	if (allText.includes("bad-status-primary")) {
		const results = toolResultTexts(messages);
		if (results.length === 0) return toolReply("subagent", { action: "status", jobId: "x" });
		return textReply(`BADSTATUS_RESULT:${results[results.length - 1]!.slice(0, 300)}`);
	}
	// Plain prompts (also used for echo/no-session checks).
	if (!allText.includes("delegate-primary")) {
		return textReply(`PLAIN_TOOLS=${tools.join(",")} MODEL=${body.model}`);
	}

	// Segment at the latest delegate-primary prompt so a second scenario in the
	// same session starts from a clean subagent-call state.
	let scenarioIdx = -1;
	messages.forEach((m, i) => {
		if (m.role === "user" && contentText(m).includes("delegate-primary")) scenarioIdx = i;
	});
	const segment = scenarioIdx >= 0 ? messages.slice(scenarioIdx + 1) : messages;
	const initialText = scenarioIdx >= 0 ? contentText(messages[scenarioIdx]!) : "";
	const type = /type=(\w+)/.exec(initialText)?.[1] ?? "scout";
	const context = /context=(\w+)/.exec(initialText)?.[1] ?? "fresh";
	const task = /task=(.+)/.exec(initialText)?.[1]?.split(/\s+then=/)[0] ?? "echo-tools";
	const then = /then=(\w+)/.exec(initialText)?.[1] ?? "";
	const scopes = /scopes=(\S+)/.exec(initialText)?.[1];
	const access = scopes ? JSON.parse(scopes) : type === "full" || then === "capacity" ? "inherit" : type === "research" ? { enable: ["lookups"] } : { read: ["**"], ...(type === "edit" ? { write: ["**"] } : {}) };
	const calls = subagentCalls(segment);
	const start = calls.find((c) => c.action === "start");
	const startResult = start?.result;
	const firstJob = startResult?.jobs?.[0];
	const jobId: string | undefined = typeof firstJob?.jobId === "string" ? firstJob.jobId : undefined;

	// A notice from a previous turn is in the conversation as user text.
	const noticeSeen = segment.map(contentText).join("\n").includes("Subagent “");

	if (!start) {
		const job = { name: `Fixture ${type}`, task, model: "quick", context, access };
		const jobs = then === "batch"
			? [{ ...job, name: "Batch first", task: "echo-tools batch-first-task" }, { ...job, name: "Batch second", ...(type === "research" ? { access: { read: ["**"] } } : {}), task: "echo-tools batch-second-task" }]
			: then === "nullscope" ? [job, { ...job, name: "Null scope", access: null }]
			: then === "badbatch" ? [job, null] : [job];
		return toolReply("subagent", { action: "start", jobs });
	}
	if (!jobId) {
		return textReply(`PRIMARY_START_FAILED:${JSON.stringify(startResult ?? null)}`);
	}

	const last = calls[calls.length - 1]!;
	const bashCalls = segment.reduce(
		(total, m) => total + (m.role === "assistant" ? (m.tool_calls ?? []).filter((c: AnyMessage) => c?.function?.name === "bash").length : 0),
		0,
	);

	if (then === "cancel" && !calls.some((c) => c.action === "cancel") && last.action === "start") {
		return toolReply("subagent", { action: "cancel", jobId });
	}
	if ((then === "bash" || then === "escape") && last.action === "start" && bashCalls === 0) {
		return toolReply("bash", { command: then === "escape" ? "sleep 20" : "sleep 3" });
	}
	if ((then === "bash" || then === "escape") && bashCalls > 0 && !noticeSeen) {
		// End this run; the queued followUp notice starts the next one.
		return textReply("PRIMARY_WAITING");
	}
	if (then === "capacity") {
		const starts = calls.filter((c) => c.action === "start").length;
		if (starts < 6) {
			return toolReply("subagent", {
				action: "start",
				jobs: [{ name: `Fixture ${type} ${starts + 1}`, task, model: "quick", access, context }],
			});
		}
		return textReply(`PRIMARY_CAPACITY:${JSON.stringify(last.result ?? null)}`);
	}

	if (last.action === "result" && last.result && typeof last.result.outcome === "string") {
		return textReply(`PRIMARY_RESULT:${last.result.outcome}:${String(last.result.message ?? "").slice(0, 300)}`);
	}
	if (last.action === "result" && last.result?.code === "result_not_ready") {
		return textReply("PRIMARY_WAITING");
	}
	// A completion notice in this conversation means a follow-up turn started after
	// the inbox record was persisted: read the result directly.
	if (noticeSeen && !calls.some((c) => c.action === "result")) {
		return toolReply("subagent", { action: "result", jobId });
	}
	if (last.action === "status") {
		const unread: any[] = Array.isArray(last.result?.unread) ? last.result.unread : [];
		const found = unread.find((u) => u.jobId === jobId);
		if (found) return toolReply("subagent", { action: "result", jobId });
		return textReply("PRIMARY_WAITING");
	}
	if (noticeSeen && !calls.some((c) => c.action === "status")) {
		return toolReply("subagent", { action: "status" });
	}
	// Default after start/cancel/bash-result: check status (its result branches above on the next turn).
	if (last.action === "start" || last.action === "cancel" || last.args?.action === undefined) {
		if (then === "bash" && last.action !== "start" && !noticeSeen) return textReply("PRIMARY_WAITING");
		return toolReply("subagent", { action: "status" });
	}
	return textReply("PRIMARY_WAITING");
}

export interface FixtureProvider {
	port: number;
	requests: LoggedRequest[];
	close(): Promise<void>;
}

export async function startFixtureProvider(): Promise<FixtureProvider> {
	const requests: LoggedRequest[] = [];
	let callCounter = 0;
	const server: Server = createServer(async (req, res) => {
		const url = req.url ?? "";
		if (req.method === "GET" && url.includes("/models")) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
			return;
		}
		if (req.method !== "POST" || !url.includes("/chat/completions")) {
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "not found" }));
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as AnyMessage;
		const messages: AnyMessage[] = body.messages ?? [];
		const tools: string[] = (body.tools ?? [])
			.map((t: AnyMessage) => t?.function?.name ?? t?.name)
			.filter((name: unknown): name is string => typeof name === "string");
		const text = messages.map(contentText).join("\n");
		requests.push({
			model: String(body.model ?? ""),
			tools,
			grepDescription: (body.tools ?? []).find((t: AnyMessage) => t?.function?.name === "grep")?.function?.description,
			subagentParameters: (body.tools ?? []).find((t: AnyMessage) => t?.function?.name === "subagent")?.function?.parameters,
			toolResults: toolResultTexts(messages),
			reasoningEffort: typeof body.reasoning_effort === "string" ? body.reasoning_effort : undefined,
			text,
		});

		const isWorker = !tools.includes("subagent");
		// Hold turn two of the disposable crash fixture. The first turn only
		// read a text file, so there is no command process to orphan on exit.
		if (isWorker && text.includes("crash-after-read") && messages.some((m) => m.role === "tool")) return;
		const lastUserText = contentText(messages.filter((message) => message.role === "user").at(-1) ?? {});
		const probe = /^catalog-probe (\w+)/.exec(lastUserText)?.[1];
		const system = messages.filter((message) => message.role === "system").map(contentText).join("\n");
		const decision = probe ? textReply(`CATALOG:${probe}:${tools.includes("subagent")}:${system.includes("freshAlias")}:${system.includes("freshCapability")}:${system.includes("quick: Fixture worker")}`)
			: isWorker || lastUserText === "codemode-mcp" ? workerReply(body, messages, tools, text)
			: primaryReply(body, messages, tools, text);
		const id = `chatcmpl-fixture-${++callCounter}`;
		const message: AnyMessage = decision.tool
			? {
					role: "assistant",
					content: decision.reply || null,
					tool_calls: [
						{
							id: `call_${callCounter}`,
							type: "function",
							function: { name: decision.tool.name, arguments: JSON.stringify(decision.tool.args) },
						},
					],
				}
			: { role: "assistant", content: decision.reply };
		const created = Math.floor(Date.now() / 1000);
		const finishReason = decision.tool ? "tool_calls" : "stop";
		if (body.stream) {
			// Pi's openai-completions transport streams SSE; a plain JSON body reads as
			// "Stream ended without finish_reason".
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: AnyMessage, finish: string | null) =>
				`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
			if (decision.tool) {
				const args = JSON.stringify(decision.tool.args);
				res.write(
					chunk(
						{
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: `call_${callCounter}`,
									type: "function",
									function: { name: decision.tool.name, arguments: "" },
								},
							],
						},
						null,
					),
				);
				res.write(
					chunk(
						{ tool_calls: [{ index: 0, function: { arguments: args } }] },
						null,
					),
				);
			} else if (decision.reply) {
				res.write(chunk({ role: "assistant", content: decision.reply }, null));
			}
			res.write(chunk({}, finishReason));
			res.end("data: [DONE]\n\n");
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				id,
				object: "chat.completion",
				created,
				model: body.model,
				choices: [{ index: 0, message, finish_reason: finishReason }],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
			}),
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	return {
		port,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections?.();
			}),
	};
}
