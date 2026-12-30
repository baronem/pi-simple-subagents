import { createServer, type ServerResponse } from "node:http";
import { rename, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Obj = Record<string, any>;
type Action = "start" | "status" | "result";
type Kind = "primary" | "worker" | "catalog";

export interface LoggedRequest {
	kind: Kind;
	model: string;
	tools: string[];
	toolResults: string[];
	reasoningEffort?: string;
	text: string;
}

interface FixtureError {
	scenario: string;
	kind: "unexpected_response" | "unsupported_interaction";
	action: string;
	expected: string;
	actual: string;
	message: string;
}

export interface FixtureProvider {
	port: number;
	requests: LoggedRequest[];
	readonly error: FixtureError | undefined;
	assertHealthy(): void;
	close(): Promise<void>;
}

const expected = {
	start: 'JSON {"jobs":[{"jobId":"…","name":"…"}]} with optional guidance on the next line',
	status: 'JSON with capacity, active and unread',
	result: 'JSON with jobId, outcome and message',
};
const outcomes = ["completed", "failed", "cancelled"];
const holdScript = fileURLToPath(new URL("./hold.mjs", import.meta.url));

function excerpt(text: unknown, max = 380) {
	const value = typeof text === "string" ? text : JSON.stringify(text) ?? String(text);
	return value.length <= max ? value : `${value.slice(0, max)}… (${value.length} chars total)`;
}

function object(value: unknown): value is Obj {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function content(message: Obj) {
	return typeof message.content === "string" ? message.content : Array.isArray(message.content)
		? message.content.map((part) => typeof part?.text === "string" ? part.text : "").join("\n") : "";
}

function toolResults(messages: Obj[]) { return messages.filter((m) => m.role === "tool").map(content); }

interface Rejection {
	expectRejection?: boolean;
	rejectionCode?: string;
	allowUnstructuredRejection?: boolean;
}

export function parseSubagentToolResult(action: Action, raw: string | undefined, rejection: Rejection = {}) {
	if (raw === undefined) return { status: "missing", action } as const;
	const unexpected = (reason: string) => ({ status: "unexpected", action, reason, expected: expected[action], actual: excerpt(raw) }) as const;
	let payload: Obj;
	let guidance: string | undefined;
	try {
		// Pi joins the text blocks with a newline for openai-completions. The
		// subagent tool emits compact JSON as its first block, not pretty JSON.
		const newline = action === "start" ? raw.indexOf("\n") : -1;
		payload = JSON.parse(newline < 0 ? raw : raw.slice(0, newline));
		if (newline >= 0) guidance = raw.slice(newline + 1);
	} catch {
		if (rejection.expectRejection && rejection.allowUnstructuredRejection && raw.startsWith("Invalid subagent arguments at ")) {
			return { status: "rejected", action, code: "invalid_input" } as const;
		}
		return unexpected("invalid JSON or unexpected trailing text");
	}
	if (!object(payload)) return unexpected("expected a JSON object");
	if (typeof payload.code === "string" && typeof payload.message === "string") {
		if (rejection.expectRejection && (!rejection.rejectionCode || rejection.rejectionCode === payload.code)) {
			return { status: "rejected", action, code: payload.code } as const;
		}
		if (action === "result" && payload.code === "result_not_ready") return { status: "not_ready", action } as const;
		return unexpected(`unexpected rejection code ${payload.code}`);
	}
	if (rejection.expectRejection) return unexpected("expected a rejection, received a success payload");
	if (action === "start") {
		if (!Array.isArray(payload.jobs) || !payload.jobs.length) return unexpected("jobs must be a nonempty array");
		if (!payload.jobs.every((job) => object(job) && typeof job.jobId === "string" && job.jobId && typeof job.name === "string")) {
			return unexpected("expected each job to have a nonempty jobId and a name");
		}
	} else if (action === "result") {
		if (typeof payload.jobId !== "string" || !outcomes.includes(payload.outcome) || typeof payload.message !== "string") {
			return unexpected("invalid jobId, outcome or message");
		}
	} else if (!object(payload.capacity) || !Array.isArray(payload.active) || !Array.isArray(payload.unread)) {
		return unexpected("invalid status payload");
	}
	return { status: "ok", action, payload, guidance } as const;
}

class WireError extends Error {
	constructor(readonly action: string, readonly expected: string, readonly actual: unknown, message: string,
		readonly kind: FixtureError["kind"] = "unsupported_interaction") { super(message); }
}

const text = (reply: string) => ({ reply, tool: undefined });
const tool = (name: string, args: Obj) => ({ reply: "", tool: { name, args } });
const subagent = (action: Action, args: Obj) => tool("subagent", { action, ...args });
type Decision = ReturnType<typeof text> | ReturnType<typeof tool>;

function handleWorker(prompt: string, results: string[], request: LoggedRequest): Decision {
	const script = /^scope-tools (.+)$/m.exec(prompt)?.[1];
	if (script) {
		let calls: unknown;
		try { calls = JSON.parse(script); } catch { /* report the failed script below */ }
		if (!Array.isArray(calls) || !calls.every((c) => Array.isArray(c) && c.length === 2 && typeof c[0] === "string" && object(c[1]))) {
			throw new WireError("scope-tools", "JSON array of [tool name, arguments] pairs", script, "Malformed worker fixture script");
		}
		if (results.length > calls.length) throw new WireError("scope-tools", `${calls.length} tool results`, results, "Unexpected extra worker tool result");
		const next = calls[results.length];
		return next ? tool(next[0], next[1]) : text(JSON.stringify(results));
	}
	if (/^echo-tools\b/m.test(prompt)) {
		return text(`TOOLS=${request.tools.join(",")} MODEL=${request.model} EFFORT=${request.reasoningEffort ?? "-"}`);
	}
	throw new WireError("worker-task", "scope-tools or echo-tools task", prompt, "Unsupported worker fixture task");
}

function sh(value: string) { return `'${value.replaceAll("'", `'\\''`)}'`; }
const isNotice = (value: string) => /^Subagent “.+?” \(.+?\) (completed|failed|cancelled) in /m.test(value);

function handlePrimary(prompt: string, segment: Obj[], request: LoggedRequest, injectWrongResult: () => boolean, errorFile?: string): Decision {
	if (prompt.startsWith("subagent-call ")) {
		const rest = prompt.slice("subagent-call ".length);
		const space = rest.indexOf(" ");
		const action = space < 0 ? rest : rest.slice(0, space);
		if (!["start", "status", "result", "cancel"].includes(action)) {
			throw new WireError("subagent-call", "start, status, result, or cancel", action, "Unsupported subagent fixture action");
		}
		let args: Obj = {};
		if (space >= 0) {
			const rawArgs = rest.slice(space + 1).trim();
			try { args = JSON.parse(rawArgs); }
			catch { throw new WireError("subagent-call", "JSON object arguments", rawArgs, "Malformed subagent fixture arguments"); }
			if (!object(args)) throw new WireError("subagent-call", "JSON object arguments", rawArgs, "Malformed subagent fixture arguments");
		}
		const calls = segment.flatMap((m) => m.role === "assistant" ? m.tool_calls ?? [] : []);
		const call = calls.find((entry: Obj) => {
			if (entry.function?.name !== "subagent") return false;
			try { return JSON.parse(entry.function.arguments).action === action; }
			catch { return false; }
		});
		if (!call) return tool("subagent", { ...args, action });
		const result = segment.find((m) => m.role === "tool" && m.tool_call_id === call.id);
		return text(result ? `PRIMARY_TOOL_DONE:${action}` : "PRIMARY_WAITING");
	}
	if (prompt.startsWith("delegate-batch ")) {
		const then = /\sthen=([\w-]+)/.exec(prompt)?.[1];
		if (then && then !== "expect-rejected") {
			throw new WireError("start", "then=expect-rejected or no suffix", prompt, "Unsupported batch fixture script");
		}
		const count = Number(/\bcount=(\d+)/.exec(prompt)?.[1] ?? "0");
		if (!Number.isInteger(count) || count < 1 || count > 50) {
			throw new WireError("start", "count between 1 and 50", prompt, "Unsupported batch fixture count");
		}
		const calls = segment.flatMap((m) => m.role === "assistant" ? m.tool_calls ?? [] : []);
		const start = calls.find((entry: Obj) => {
			if (entry.function?.name !== "subagent") return false;
			try { return JSON.parse(entry.function.arguments).action === "start"; }
			catch { return false; }
		});
		if (!start) {
			const type = /\btype=(\w+)/.exec(prompt)?.[1] ?? "scout";
			const context = /\bcontext=(\w+)/.exec(prompt)?.[1] ?? "fresh";
			const scopes = /\bscopes=(\S+)/.exec(prompt)?.[1];
			let access: unknown = type === "full" ? "inherit" : { read: ["**"] };
			if (scopes) {
				try { access = JSON.parse(scopes); }
				catch { throw new WireError("start", "JSON access object", scopes, "Malformed fixture scopes"); }
			}
			const holdDir = /\bholdDir=(\S+)/.exec(prompt)?.[1];
			const baseTask = /\stask=(.*?)(?:\s+then=\w+)?$/.exec(prompt)?.[1] ?? "echo-tools";
			const jobs = Array.from({ length: count }, (_, index) => ({
				name: `Fixture batch ${index + 1}`,
				task: holdDir
					? `scope-tools ${JSON.stringify([["bash", {
						command: [process.execPath, holdScript, join(holdDir, `hold-${index + 1}.json`)].map(sh).join(" "),
					}]])}`
					: baseTask,
				model: "quick",
				context,
				access,
			}));
			return subagent("start", { jobs });
		}
		const raw = (() => {
			const message = segment.find((m) => m.role === "tool" && m.tool_call_id === start.id);
			return message ? content(message) : undefined;
		})();
		const started = parseSubagentToolResult("start", raw, then === "expect-rejected" ? {
			expectRejection: true, rejectionCode: "invalid_input", allowUnstructuredRejection: true,
		} : {});
		if (started.status === "unexpected") {
			throw new WireError("start", started.expected, started.actual, `Unexpected batch start tool result: ${started.reason}`, "unexpected_response");
		}
		if (started.status === "rejected") return text(`PRIMARY_BATCH_REJECTED:${started.code}`);
		if (started.status !== "ok") return text("PRIMARY_WAITING");
		return text(`PRIMARY_BATCH_STARTED:${started.payload.jobs.length}`);
	}
	if (prompt === "codemode-mcp") {
		const [result] = toolResults(segment);
		return result === undefined ? tool("codemode", { code: "return await tools.mcp__fixture__ping({})" }) : text(`CODEMODE_MCP:${excerpt(result)}`);
	}
	if (!prompt.startsWith("delegate-primary ")) return text(`PLAIN_TOOLS=${request.tools.join(",")} MODEL=${request.model}`);
	const then = /\sthen=(\w+)$/.exec(prompt)?.[1];
	if (then && !["wait", "escape", "badbatch"].includes(then)) {
		throw new WireError("start", "then=wait, then=escape, then=badbatch or no suffix", prompt, "Unsupported primary fixture script");
	}
	const calls = segment.flatMap((m) => m.role === "assistant" ? m.tool_calls ?? [] : []);
	const startCalls = calls.filter((call: Obj) => call.function?.name === "subagent").map((call: Obj) => {
		try { return { id: call.id, args: JSON.parse(call.function.arguments) }; }
		catch { throw new WireError("subagent", "valid tool call arguments", call, "Malformed subagent tool invocation"); }
	});
	const start = startCalls.find((call: Obj) => call.args.action === "start");
	if (!start) {
		const type = /\btype=(\w+)/.exec(prompt)?.[1] ?? "scout";
		const context = /\bcontext=(\w+)/.exec(prompt)?.[1] ?? "fresh";
		const task = /\stask=(.*?)(?:\s+then=\w+)?$/.exec(prompt)?.[1] ?? "echo-tools";
		const scopes = /\bscopes=(\S+)/.exec(prompt)?.[1];
		let access: unknown = type === "full" ? "inherit" : { read: ["**"] };
		if (scopes) {
			try { access = JSON.parse(scopes); }
			catch { throw new WireError("start", "JSON access object", scopes, "Malformed fixture scopes"); }
		}
		const job = { name: `Fixture ${type}`, task, model: "quick", context, access };
		return subagent("start", { jobs: then === "badbatch" ? [job, null] : [job] });
	}
	const resultText = (id: string) => {
		const message = segment.find((m) => m.role === "tool" && m.tool_call_id === id);
		return message ? content(message) : undefined;
	};
	let raw = resultText(start.id);
	if (raw !== undefined && injectWrongResult()) raw = '{"jobs":[{"unexpected":true}],"note":"injected wrong-start-result fault"}';
	const started = parseSubagentToolResult("start", raw, then === "badbatch" ? {
		expectRejection: true, rejectionCode: "invalid_input", allowUnstructuredRejection: true,
	} : {});
	if (started.status === "unexpected") {
		throw new WireError("start", started.expected, started.actual, `Unexpected start tool result: ${started.reason}`, "unexpected_response");
	}
	if (started.status === "rejected") return text(`PRIMARY_START_REJECTED:${started.code}`);
	if (started.status !== "ok") return text("PRIMARY_WAITING");
	const jobId = started.payload.jobs[0].jobId;
	if (then === "escape" && !calls.some((call: Obj) => call.function?.name === "bash")) {
		if (!errorFile) throw new WireError("bash", "FIXTURE_ERROR_FILE with a disposable case directory", "unset", "Parent hold needs a case directory");
		const command = [process.execPath, holdScript, join(dirname(errorFile), "primary-hold.json")].map(sh).join(" ");
		return tool("bash", { command });
	}
	const result = startCalls.find((call: Obj) => call.args.action === "result");
	if (!result) {
		const notice = segment.some((message) => isNotice(content(message)) && content(message).includes(`(${jobId})`));
		return notice ? subagent("result", { jobId }) : text("PRIMARY_WAITING");
	}
	const parsed = parseSubagentToolResult("result", resultText(result.id));
	if (parsed.status === "unexpected") {
		throw new WireError("result", parsed.expected, parsed.actual, `Unexpected result tool response: ${parsed.reason}`, "unexpected_response");
	}
	if (parsed.status === "not_ready") {
		throw new WireError("result", `saved result for notified job ${jobId}`, resultText(result.id), "Notified result was not ready", "unexpected_response");
	}
	if (parsed.status === "ok") {
		if (parsed.payload.jobId !== jobId) {
			throw new WireError("result", `result for ${jobId}`, parsed.payload, "Result belongs to a different job", "unexpected_response");
		}
		return text(`PRIMARY_RESULT:${parsed.payload.outcome}:${parsed.payload.message.slice(0, 300)}`);
	}
	return text("PRIMARY_WAITING");
}

function sendCompletion(res: ServerResponse, body: Obj, decision: Decision, serial: number) {
	const id = `chatcmpl-fixture-${serial}`;
	const call = decision.tool && {
		id: `call_${serial}`, type: "function",
		function: { name: decision.tool.name, arguments: JSON.stringify(decision.tool.args) },
	};
	const header = { id, created: Math.floor(Date.now() / 1000), model: body.model };
	const finish = call ? "tool_calls" : "stop";
	if (body.stream) {
		res.writeHead(200, { "content-type": "text/event-stream" });
		const chunk = (delta: Obj, finishReason: string | null) => res.write(`data: ${JSON.stringify({
			...header, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finishReason }],
		})}\n\n`);
		chunk({ role: "assistant", ...(call ? { tool_calls: [{ ...call, index: 0 }] } : { content: decision.reply }) }, null);
		chunk({}, finish);
		res.end("data: [DONE]\n\n");
	} else {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ...header, object: "chat.completion", choices: [{ index: 0, finish_reason: finish,
			message: { role: "assistant", content: decision.reply || null, ...(call ? { tool_calls: [call] } : {}) },
		}], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
	}
}

export async function startFixtureProvider(options: { scenario?: string; errorFile?: string; fault?: string } = {}): Promise<FixtureProvider> {
	const scenario = options.scenario ?? process.env.FIXTURE_SCENARIO ?? "fixture";
	const errorFile = options.errorFile ?? process.env.FIXTURE_ERROR_FILE;
	const fault = options.fault ?? process.env.FIXTURE_FAULT;
	if (fault && fault !== "wrong-start-result") throw new Error(`Unknown FIXTURE_FAULT ${JSON.stringify(fault)}`);
	const requests: LoggedRequest[] = [];
	let faultUsed = false;
	let error: FixtureError | undefined;
	let closing = false;
	const server = createServer((req, res) => {
		async function reply() {
			if (req.method === "GET" && req.url === "/v1/models") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
				return;
			}
			if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
				throw new WireError("HTTP request", "POST /v1/chat/completions or GET /v1/models", `${req.method} ${req.url}`, "Unexpected fixture route");
			}
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk);
			const raw = Buffer.concat(chunks).toString("utf8");
			let body: unknown;
			try { body = JSON.parse(raw); } catch { /* diagnostic below */ }
			if (!object(body) || !Array.isArray(body.messages) || !body.messages.every(object)) {
				throw new WireError("HTTP request", "JSON chat request with messages", raw, "Malformed fixture request");
			}
			const messages: Obj[] = body.messages;
			let user = messages.length - 1;
			for (; user >= 0; user--) if (messages[user]!.role === "user" && !isNotice(content(messages[user]!))) break;
			const prompt = user < 0 ? "" : content(messages[user]!);
			const segment = messages.slice(user + 1);
			const tools = (body.tools ?? []).map((t: Obj) => t.function?.name ?? t.name).filter((name: unknown) => typeof name === "string");
			const probe = /^catalog-probe (\w+)$/.exec(prompt)?.[1];
			const kind = probe ? "catalog" : prompt.includes("Delegated task:\n") ? "worker" : "primary";
			const request = { kind, model: body.model, tools, reasoningEffort: body.reasoning_effort,
				text: messages.map(content).join("\n"), toolResults: toolResults(messages) } satisfies LoggedRequest;
			const serial = requests.push(request);
			let decision: Decision;
			if (probe) {
				const system = messages.filter((m) => m.role === "system").map(content).join("\n");
				decision = text(`CATALOG:${probe}:${tools.includes("subagent")}:${system.includes("freshAlias")}:${system.includes("freshCapability")}:${system.includes("quick: Fixture worker")}`);
			} else if (kind === "worker") {
				decision = handleWorker(prompt.split("Delegated task:\n").at(-1)!, toolResults(segment), request);
			} else {
				decision = handlePrimary(prompt, segment, request, () => {
					if (fault !== "wrong-start-result" || faultUsed) return false;
					return faultUsed = true;
				}, errorFile);
			}
			sendCompletion(res, body, decision, serial);
		}
		void reply().catch(async (cause) => {
			if (closing) { res.destroy(); return; }
			const failure = cause instanceof WireError ? cause : new WireError("HTTP request", "successful chat completion", String(cause), "Fixture handler failed");
			const { action, expected, kind } = failure;
			const actual = excerpt(failure.actual);
			const message = `${failure.message} (scenario=${scenario}, action=${action}); expected ${expected}; received ${actual}`;
			const data = { scenario, kind, action, expected, actual, message };
			if (!error) {
				error = data;
				console.error(`[fixture-provider] ${message}`);
				if (errorFile) {
					try {
						const temp = `${errorFile}.${process.pid}.tmp`;
						await writeFile(temp, JSON.stringify(data));
						await rename(temp, errorFile);
					} catch (writeError) { console.error(`[fixture-provider] could not write error file: ${writeError}`); }
				}
			}
			if (res.headersSent || res.destroyed) { res.destroy(); return; }
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: data }));
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
	});
	return {
		port: (server.address() as AddressInfo).port, requests,
		get error() { return error; },
		assertHealthy() { if (error) throw new Error(error.message); },
		close: () => new Promise<void>((resolve, reject) => {
			closing = true;
			server.close((err) => err ? reject(err) : resolve());
			server.closeAllConnections();
		}),
	};
}
