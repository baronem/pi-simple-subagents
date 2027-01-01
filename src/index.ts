import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	SessionManager,
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { createSubagentParams, prepareSubagentArguments } from "./tool-schema.ts";
import { createWorkerFork } from "./forks.ts";
import { InboxStore, inboxFilePath } from "./inbox.ts";
import { ToolError } from "./types.ts";
import { parseToolInput } from "./validate.ts";
import { Supervisor, type DispatchSnapshot } from "./supervisor.ts";
import { RpcWorkerAdapter } from "./worker.ts";
import { loadCatalog, type Catalog } from "./settings.ts";
import { snapshotTools } from "./worker-loadout.ts";

const STATUS_KEY = "pi-simple-subagents";
const FINISHED_ROW_COLOR = "\x1b[38;2;80;87;91m";
const styleFinishedRow = (row: string) => `${FINISHED_ROW_COLOR}${row}\x1b[39m`;
const START_GUIDANCE = "End your turn now unless you already have other independent work to do. Doing no more work until subagents notify you is valid; do not invent work, poll, sleep, or check on subagents just to stay busy. Completion notices will wake you; call `result` only after the notice arrives.";

type ErrorDetails = { code: string; message: string };

function errorResult(error: ToolError) {
	const details: ErrorDetails = { code: error.code, message: error.message };
	return {
		content: [{ type: "text" as const, text: JSON.stringify(details) }],
		details,
		isError: true,
	};
}

function successResult(payload: unknown, guidance?: string) {
	const content = [{ type: "text" as const, text: JSON.stringify(payload) }];
	if (guidance) content.push({ type: "text", text: guidance });
	return { content, details: payload };
}

export default function simpleSubagents(pi: ExtensionAPI) {
	let supervisor: Supervisor | undefined;
	let latestCtx: ExtensionContext | undefined;
	let registered = false;
	let catalogPromise: Promise<Catalog | undefined> | undefined;
	let removeInput: (() => void) | undefined;

	const notifyWarning = (message: string) => {
		try {
			if (latestCtx?.mode === "tui") latestCtx.ui.notify(message, "warning");
			else process.stderr.write(`${message}\n`);
		} catch {
			/* ignore */
		}
	};

	const buildSupervisor = (ctx: ExtensionContext, catalog: Catalog): Supervisor => {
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
			catalog,
			sendReminder: (content) => pi.sendMessage({ customType: `${STATUS_KEY}-reminder`, content, display: true }, { triggerTurn: true, deliverAs: "steer" }),
			sendNotice: ({ jobId, name, outcome, runtime }) => {
				pi.sendMessage(
					{
						customType: STATUS_KEY,
						content: `Subagent “${name}” (${jobId}) ${outcome} in ${runtime}. Use result with job ID ${jobId} to read the answer.`,
						display: true,
						details: { jobId, name, outcome, runtime },
					},
					{ triggerTurn: true, deliverAs: "followUp" },
				);
			},
			sendNudge: () => {
				pi.sendMessage(
					{
						customType: `${STATUS_KEY}-nudge`,
						content: "Some subagents have finished. Let their completion notices come through before picking up more work.",
						display: false,
					},
					{ triggerTurn: true, deliverAs: "steer" },
				);
			},
			onStatusChange: (rows) => {
				try {
					if (latestCtx?.mode !== "tui") return;
					const options = { placement: "belowEditor" } as const;
					if (!rows) {
						latestCtx.ui.setWidget(STATUS_KEY, undefined, options);
						return;
					}
					latestCtx.ui.setWidget(STATUS_KEY, () => ({
						render(width) {
							// Keep the stock widget's horizontal inset without letting rows wrap.
							const inset = width > 2 ? 1 : 0;
							return rows.map((row) => " ".repeat(inset) + truncateToWidth(
								row, width - 2 * inset, row.startsWith(FINISHED_ROW_COLOR) ? styleFinishedRow("…") : "…",
							));
						},
						invalidate() {},
					}), options);
				} catch {
					/* ignore */
				}
			},
			styleFinishedRow: ctx.mode === "tui" ? styleFinishedRow : undefined,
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

	const registerToolOnce = (catalog: Catalog) => {
		if (registered) return;
		const optInCapabilities = [...catalog.capabilities].filter(([, capability]) => capability.loading === undefined);
		const { maxActiveWorkers } = catalog;
		const parameters = createSubagentParams(maxActiveWorkers);
		registered = true;
		pi.registerTool({
			name: "subagent",
			label: "Subagent",
			description:
				"Delegate a one-shot task to a background worker, or check status, collect a result, or cancel a job. " +
				`Up to ${maxActiveWorkers} jobs can occupy slots at once, including jobs that are cancelling. New jobs are rejected at capacity, not queued. ` +
				'Use "start" with a jobs array even for a single worker. Use "result" and "cancel" with a jobId. Call "result" only after that job’s completion notification arrives. Use "status" only for occasional inspection or recovery, not to poll. ' +
				"Workers share your working directory, run in separate named session forks, and cannot spawn workers.",
			promptSnippet: "Delegate one-shot tasks to background workers and collect their results.",
			promptGuidelines: [
				`Available worker models: ${[...catalog.models].map(([name, { description }]) => `${name}: ${description}`).join("; ")}`,
				`Opt-in capabilities for \`access.enable\`: ${optInCapabilities.map(([name, { description }]) => `${name}: ${description}`).join("; ") || "none"}`,
				"Batch independent tasks, avoid overlapping edits, and do not duplicate work already delegated.",
				"Do not call `result` until after the subagent’s completion notification arrives. Do not poll for completion, use `status` to check for finished work, or read the inbox directly.",
			],
			parameters,
			prepareArguments: (raw) => prepareSubagentArguments(raw, parameters),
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
							const sessionManager = ctx.sessionManager;
							const snapshot: DispatchSnapshot = {
								cwd: ctx.cwd,
								agentDir: getAgentDir(),
								sessionDir: sessionManager.getSessionDir(),
								parentSessionFile: sessionManager.getSessionFile(),
								inheritedTools: input.jobs.some(({ access }) => access === "inherit") ? snapshotTools(pi.getActiveTools(), pi.getAllTools()) : [],
								branch: sessionManager.getBranch(),
								toolCallId,
								projectTrusted: ctx.isProjectTrusted(),
							};
							return successResult(current.start(input.jobs, snapshot), START_GUIDANCE);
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
					if (Array.isArray(fields.jobs)) {
						const count = fields.jobs.length;
						text += theme.fg("muted", ` · ${count} ${count === 1 ? "job" : "jobs"}`);
					}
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
					if (Array.isArray(parsed.jobs)) {
						const count = parsed.jobs.length;
						return new Text(theme.fg("success", `✓ ${count} ${count === 1 ? "job" : "jobs"} accepted`), 0, 0);
					}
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
						const used = `${capacity.occupied ?? active}${typeof capacity.limit === "number" ? `/${capacity.limit}` : ""}`;
						return new Text(
							theme.fg("muted", `workers ${used} active, ${unread} unread`),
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

	pi.on("session_start", async (_event, ctx) => {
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
		catalogPromise ??= loadCatalog(getAgentDir(), (provider, id) => ctx.modelRegistry.find(provider, id), notifyWarning).catch((error) => {
			notifyWarning(`Subagent tool unavailable: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		});
		const catalog = await catalogPromise;
		if (!catalog) return;
		supervisor = buildSupervisor(ctx, catalog);
		registerToolOnce(catalog);
		removeInput?.();
		if (ctx.mode === "tui") removeInput = ctx.ui.onTerminalInput((data) => {
			// Pi 1.10 has no public queue-cleared event. A key alone can be
			// consumed by an overlay, and agent_settled.aborted does not distinguish
			// a retained queue from a cleared one. Only recover on evidenced Escape.
			const signal = ctx.signal;
			if (signal && !ctx.isIdle() && matchesKey(data, "escape")) supervisor?.observeEscape(signal);
			return undefined;
		});

	});

	pi.on("message_start", (event) => {
		const message = event.message;
		if (message.role !== "custom" || message.customType !== STATUS_KEY) return;
		const id = (message.details as { jobId?: unknown } | undefined)?.jobId;
		if (typeof id === "string") supervisor?.acknowledge(id);
	});
	pi.on("turn_end", (event, ctx) => {
		// An abort during tools can leave the assistant response itself completed.
		if (event.outcome !== "completed" || event.toolResults.length === 0 || ctx.signal?.aborted) return;
		supervisor?.maybeNudgeCompletionNotices();
	});
	pi.on("agent_settled", (event) => { supervisor?.settled(event.aborted); });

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
		removeInput?.();
		removeInput = undefined;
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
