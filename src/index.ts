import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	SessionManager,
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createWorkerFork } from "./forks.ts";
import { InboxStore, inboxFilePath } from "./inbox.ts";
import { MAX_ACTIVE_WORKERS } from "./presets.ts";
import { isThinkingLevel, ToolError, type ThinkingLevel } from "./types.ts";
import { parseToolInput } from "./validate.ts";
import { Supervisor, type DispatchSnapshot } from "./supervisor.ts";
import { RpcWorkerAdapter } from "./worker.ts";
import { resolveWebToolsEntry } from "./web-tools.ts";

const STATUS_KEY = "pi-simple-subagents";

// Transport fields are optional; scope values are intentionally opaque here. Verified
// against Pi 1.10.0, a strict discriminated-union schema makes Pi reject
// invalid calls with its own uncoded "Validation failed" text before
// execute() runs, breaking the brief's coded { code, message } tool-error
// contract. The strict discriminated parser in validate.ts is therefore the
// boundary that enforces the exact per-action fields with coded errors.
const SubagentParams = Type.Object({
	action: Type.Optional(
		Type.String({
			description: 'Required. One of "start", "status", "result", or "cancel".',
		}),
	),
	name: Type.Optional(
		Type.String({
			description:
				'Required for start. Short descriptive task title. The worker session is named "SUBAGENT: <name>".',
		}),
	),
	task: Type.Optional(
		Type.String({ description: "Required for start. The instructions for the worker." }),
	),
	type: Type.Optional(
		Type.String({
			description:
				'Required for start. "scout" (read/search local files; prefer when sufficient), "research" (scout plus websearch/webfetch), "edit" (scout plus write/edit, no shell or web), or "full" (read/bash/edit/write/web plus codemode and MCP; use only when no narrower type has every tool needed). Types describe tool access, not difficulty or judgment. A write scope has no effect for scout/research; full rejects either scope.',
		}),
	),
	context: Type.Optional(
		Type.String({
			description:
				'Required for start. "fresh" (new conversation with no parent history; prefer unless the worker needs prior conversation) or "inherit" (fork with the current conversation history).',
		}),
	),
	readScope: Type.Optional(Type.Unknown({
		description: 'Optional for start. Object with exactly one non-empty allowlist or denylist of exact paths or picomatch globs (such as src/**), relative to the worker cwd or absolute. Any entry can match. Allowlist permits only matches; denylist blocks matches. Omission leaves reads unrestricted independently of writeScope. A read scope filters grep content, not names in find or ls. For an exact path containing glob metacharacters, escape them so they match literally. For example, use "report\\\\(1\\\\).ts" in the JSON list to match the file report(1).ts.',
	})),
	writeScope: Type.Optional(Type.Unknown({
		description: 'Optional for start. Same syntax as readScope, but controls writes. Omission leaves writes unrestricted independently of readScope. Edit operations require both permissions.',
	})),
	jobId: Type.Optional(
		Type.String({ description: 'Required for "result" and "cancel". The job ID returned by "start".' }),
	),
});

type ErrorDetails = { code: string; message: string };

function errorResult(error: ToolError) {
	const details: ErrorDetails = { code: error.code, message: error.message };
	return {
		content: [{ type: "text" as const, text: JSON.stringify(details) }],
		details,
		isError: true,
	};
}

function successResult(payload: unknown) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(payload) }],
		details: payload,
	};
}

function defaultThinkingFor(settings: Record<string, unknown>, provider: string, id: string): ThinkingLevel {
	const perModel = settings.modelThinkingLevels;
	if (perModel && typeof perModel === "object" && !Array.isArray(perModel)) {
		const value = (perModel as Record<string, unknown>)[`${provider}/${id}`];
		if (isThinkingLevel(value)) return value;
	}
	if (isThinkingLevel(settings.defaultThinkingLevel)) return settings.defaultThinkingLevel;
	return "medium";
}

export default function simpleSubagents(pi: ExtensionAPI) {
	let supervisor: Supervisor | undefined;
	let latestCtx: ExtensionContext | undefined;
	let registered = false;

	const notifyWarning = (message: string) => {
		try {
			if (latestCtx?.hasUI) latestCtx.ui.notify(message, "warning");
		} catch {
			/* ignore */
		}
	};

	const buildSupervisor = (ctx: ExtensionContext): Supervisor => {
		const sessionManager = ctx.sessionManager;
		const sessionId = sessionManager.getSessionId();
		const agentDir = getAgentDir();
		return new Supervisor({
			inbox: new InboxStore(inboxFilePath(agentDir, sessionId), {
				gateDir: process.env.PSS_TEST_INBOX_GATE_DIR || undefined,
			}),
			adapter: new RpcWorkerAdapter(),
			createFork: (request) =>
				createWorkerFork(
					{
						createManager: (cwd, sessionDir, options) => SessionManager.create(cwd, sessionDir, options),
						openManager: (path, sessionDir) => SessionManager.open(path, sessionDir),
					},
					request,
				),
			resolveWebToolsEntry: (context) => resolveWebToolsEntry(context),
			sendNotice: ({ jobId, name, outcome }) => {
				pi.sendMessage(
					{
						customType: STATUS_KEY,
						content:
							`Background subagent "${name}" (${jobId}) finished with outcome: ${outcome}. ` +
							`Use subagent with action "result" and jobId ${jobId} to read its result.`,
						display: true,
						details: { jobId, name, outcome },
					},
					{ triggerTurn: true, deliverAs: "followUp" },
				);
			},
			onStatusChange: (rows) => {
				try {
					if (latestCtx?.mode === "tui") latestCtx.ui.setWidget(STATUS_KEY, rows, { placement: "belowEditor" });
				} catch {
					/* ignore */
				}
			},
			notifyWarning,
			onGenerationInvalidated: () => {
				const dir = process.env.PSS_TEST_MARKER_DIR;
				if (!dir) return;
				try {
					writeFileSync(join(dir, `shutdown-${sessionId}`), "1");
				} catch {
					/* test seam only */
				}
			},
		});
	};

	const registerToolOnce = () => {
		if (registered) return;
		registered = true;
		pi.registerTool({
			name: "subagent",
			label: "Subagent",
			description:
				"Delegate a one-shot task to a background worker, or check status, collect a result, or cancel a job. Local file access is unrestricted by default through the tools the worker type provides. " +
				`Up to ${MAX_ACTIVE_WORKERS} jobs can occupy slots at once, including jobs that are cancelling. New jobs are rejected at capacity, not queued. ` +
				'Use "start" with name, task, type, and context; "status" to list active workers and unread results; and "result" or "cancel" with a jobId. ' +
				"Workers share your working directory, run in separate named session forks, and cannot spawn workers.",
			promptSnippet: "Delegate one-shot tasks to background workers and collect their results.",
			promptGuidelines: [
				"Use subagents when the user explicitly asks you to. Otherwise, delegation is optional. Consider it when parallel work would be more efficient, when it would save context, or when you can start work now that you’ll need later. For example, delegate a narrow question that takes a lot of reading to answer, or ask a worker to synthesize a large amount of material into a concise report. These are examples, not limits.",
				"Choose the narrowest worker type with the tools the task needs. Prefer scout when its tools are sufficient and fresh unless the worker needs the prior conversation. Types describe tool access, not reasoning ability.",
				"Workers share your working directory. Avoid giving concurrent workers overlapping edits.",
				"Once you hand off a task with `start`, let the subagent do that work rather than doing it yourself. You can continue with other work, but don’t look for work just to fill the time. If there’s nothing else to do, end your turn without claiming the task is complete. When the completion notice arrives, call `result`. Don’t poll `status` or `result`, or use `sleep` to wait.",
			],
			parameters: SubagentParams,
			execute: async (toolCallId, params, _signal, _onUpdate, ctx) => {
				latestCtx = ctx;
				let input;
				try {
					input = parseToolInput(params);
				} catch (error) {
					if (error instanceof ToolError) return errorResult(error);
					throw error;
				}
				const current = supervisor;
				if (!current) {
					return errorResult(
						new ToolError("invalid_input", "The subagent tool is not available in this session."),
					);
				}
				try {
					switch (input.action) {
						case "start": {
							const settings = pi.getSettings() as unknown as Record<string, unknown>;
							const sessionManager = ctx.sessionManager;
							const snapshot: DispatchSnapshot = {
								cwd: ctx.cwd,
								agentDir: getAgentDir(),
								sessionDir: sessionManager.getSessionDir(),
								parentSessionFile: sessionManager.getSessionFile(),
								primaryModel: ctx.model
									? {
											provider: ctx.model.provider,
											id: ctx.model.id,
											thinking: ctx.thinkingLevel ?? "medium",
										}
									: undefined,
								branch: sessionManager.getBranch(),
								toolCallId,
								projectTrusted: ctx.isProjectTrusted(),
								modelExists: (provider, id) => ctx.modelRegistry.find(provider, id) !== undefined,
								defaultThinkingFor: (provider, id) => defaultThinkingFor(settings, provider, id),
							};
							return successResult(current.start(input, snapshot));
						}
						case "status":
							return successResult(await current.status());
						case "result":
							return successResult(await current.result(input.jobId));
						case "cancel":
							return successResult(await current.cancel(input.jobId));
					}
				} catch (error) {
					if (error instanceof ToolError) return errorResult(error);
					throw error;
				}
			},
			renderCall(args, theme, { expanded }) {
				const fields = (args ?? {}) as Record<string, unknown>;
				if (expanded) {
					const lines = Object.entries(fields).map(([key, value]) => {
						const text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
						return `  ${key}: ${text.replace(/\r\n/g, "\n").replace(/\n/g, "\n    ")}`;
					});
					// Make terminal control characters visible without escaping line breaks or tabs.
					const detail = lines.join("\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (ch) =>
						`\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
					);
					return new Text(theme.fg("toolTitle", theme.bold("subagent")) + (detail ? `\n${detail}` : ""), 0, 0);
				}
				const action = typeof fields.action === "string" ? fields.action : "...";
				let text = theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", action);
				if (action === "start") {
					const name = typeof fields.name === "string" ? fields.name : "...";
					const type = typeof fields.type === "string" ? fields.type : "?";
					const context = typeof fields.context === "string" ? fields.context : "?";
					text += theme.fg("muted", ` ${type}/${context} `) + theme.fg("dim", name);
				} else if (action === "result" || action === "cancel") {
					text += theme.fg("muted", ` ${typeof fields.jobId === "string" ? fields.jobId : ""}`);
				}
				return new Text(text, 0, 0);
			},
			renderResult(result, { expanded }, theme, context) {
				if (expanded) {
					const detail = result.content
						.filter((part) => part.type === "text")
						.map(({ text }) => {
							try {
								const payload = JSON.parse(text);
								if (payload && typeof payload === "object") {
									// Show answers and error messages as plain text, alongside all metadata.
									if (typeof payload.message === "string") {
										const { message, ...metadata } = payload;
										return `${JSON.stringify(metadata, null, 2)}\n\nmessage:\n${message}`;
									}
									return JSON.stringify(payload, null, 2);
								}
							} catch {
								/* Pi can supply an unstructured error instead of a JSON payload. */
							}
							return text;
						})
						.join("\n")
						.replace(/\r\n/g, "\n")
						.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (ch) =>
							`\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
						);
					return new Text(context.isError || result.isError ? theme.fg("error", detail) : detail, 0, 0);
				}
				const textBlock = result.content.find((part) => part.type === "text");
				const text = textBlock && textBlock.type === "text" ? textBlock.text : "";
				try {
					const parsed = JSON.parse(text) as Record<string, unknown>;
					if (typeof parsed.code === "string") {
						return new Text(theme.fg("error", `${String(parsed.code)}: ${String(parsed.message ?? "")}`), 0, 0);
					}
					if (result.isError) return new Text(theme.fg("error", text), 0, 0);
					if (typeof parsed.jobId === "string" && typeof parsed.state === "string") {
						return new Text(
							theme.fg("success", "✓ ") +
								theme.fg("toolTitle", String(parsed.name ?? parsed.jobId)) +
								theme.fg("muted", ` (${String(parsed.jobId)}) ${String(parsed.state)}`),
							0,
							0,
						);
					}
					if (typeof parsed.outcome === "string") {
						const firstLine = String(parsed.message ?? "").split("\n")[0] ?? "";
						return new Text(
							theme.fg("success", "✓ ") +
								theme.fg("toolTitle", String(parsed.name ?? "")) +
								theme.fg("muted", ` (${String(parsed.outcome)}) `) +
								theme.fg("dim", firstLine.length > 90 ? `${firstLine.slice(0, 90)}…` : firstLine),
							0,
							0,
						);
					}
					if (parsed.capacity && typeof parsed.capacity === "object") {
						const capacity = parsed.capacity as { occupied?: number; limit?: number };
						const active = Array.isArray(parsed.active) ? parsed.active.length : 0;
						const unread = Array.isArray(parsed.unread) ? parsed.unread.length : 0;
						return new Text(
							theme.fg("muted", `workers ${String(capacity.occupied ?? active)}/${String(capacity.limit ?? MAX_ACTIVE_WORKERS)} active, ${unread} unread`),
							0,
							0,
						);
					}
				} catch {
					/* fall through to raw text */
				}
				return new Text(result.isError ? theme.fg("error", text) : text, 0, 0);
			},
		});
	};

	pi.on("session_start", async (event, ctx) => {
		latestCtx = ctx;
		const sessionManager = ctx.sessionManager;
		// --no-session (ephemeral) sessions have no session dir/file: never register there.
		// Windows is unsupported (Linux + flock is the supported setup): never register there either.
		const persistent =
			process.platform !== "win32" && Boolean(sessionManager.getSessionDir() && sessionManager.getSessionFile());
		if (!persistent) return;
		if (supervisor) {
			const previous = supervisor;
			supervisor = undefined;
			await previous.shutdown().catch(() => undefined);
		}
		supervisor = buildSupervisor(ctx);
		registerToolOnce();
		void event;
	});

	// Defensive: rejected actions must reach the model as tool errors even if a
	// runtime path drops `isError` from the direct result.
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent") return;
		const details = event.details as ErrorDetails | undefined;
		if (details && typeof details.code === "string") return { isError: true };
	});

	pi.on("session_tree", async (_event, ctx) => {
		latestCtx = ctx;
		await supervisor?.handleSessionTree();
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		latestCtx = ctx;
		const current = supervisor;
		supervisor = undefined;
		if (current) await current.shutdown();
		try {
			if (ctx.mode === "tui") ctx.ui.setWidget(STATUS_KEY, undefined, { placement: "belowEditor" });
		} catch {
			/* ignore */
		}
	});
}
