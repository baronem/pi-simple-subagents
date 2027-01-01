import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { Check } from "typebox/value";
import simpleSubagents from "../index.ts";
import { CANCELLED_MESSAGE, RpcWorkerAdapter, type WorkerHandle, type WorkerOutcome } from "../src/worker.ts";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

function createApi() {
	const tools = new Map<string, Tool>();
	const handlers = new Map<string, Handler[]>();
	type SendMessage = Parameters<ExtensionAPI["sendMessage"]>;
	const sent: Array<{ message: SendMessage[0]; options: SendMessage[1] }> = [];
	const pi = {
		registerTool(definition: Tool) {
			tools.set(definition.name, definition);
		},
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {
				const current = handlers.get(event) ?? [];
				handlers.set(event, current.filter((entry) => entry !== handler));
			};
		},
		sendMessage(...[message, options]: SendMessage) {
			sent.push({ message, options });
		},
		getActiveTools: () => [],
		getAllTools: () => [],
	};
	simpleSubagents(pi as unknown as ExtensionAPI);
	const emit = async (event: string, payload: unknown, ctx: ExtensionContext) => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};
	return { tools, sent, emit };
}

async function withAgent(fn: (agentDir: string) => Promise<void>): Promise<void> {
	const agentDir = await mkdtemp(join(tmpdir(), "pss-extension-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PI_CODING_AGENT_DIR = agentDir;
		await fn(agentDir);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(agentDir, { recursive: true, force: true });
	}
}

async function writeSettings(agentDir: string, capabilities: Record<string, unknown> = {}, longRunningReminderMinutes = 0, maxActiveWorkers = 5): Promise<void> {
	await mkdir(join(agentDir, "pi-simple-subagents"), { recursive: true });
	await writeFile(
		join(agentDir, "pi-simple-subagents", "settings.json"),
		JSON.stringify({
			models: { quick: { model: "fixture/model", thinking: "off", description: "Fixture" } },
			capabilities,
			longRunningReminderMinutes,
			maxActiveWorkers,
		}),
	);
}

function context(
	session: { dir?: string; file?: string } = {},
	options: { mode?: "rpc" | "tui"; onWidget?: (rows: unknown) => void } = {},
): ExtensionToolContext {
	const mode = options.mode ?? "rpc";
	return {
		mode,
		hasUI: false,
		cwd: "/unused",
		modelRegistry: { find: (provider: string, id: string) => (provider === "fixture" && id === "model" ? { reasoning: false } : undefined) },
		sessionManager: {
			getSessionDir: () => session.dir,
			getSessionFile: () => session.file,
			getSessionId: () => "extension-actions",
			getBranch: () => [],
		},
		isProjectTrusted: () => false,
		ui: {
			notify() {},
			setWidget(_key: string, rows: unknown) {
				options.onWidget?.(rows);
			},
			...(mode === "tui" ? { onTerminalInput: () => () => {} } : {}),
		},
		tools: [],
		executeTool: async () => {
			throw new Error("unused");
		},
	} as unknown as ExtensionToolContext;
}

function resultText(content: unknown): string {
	assert.ok(Array.isArray(content));
	const block = content.find(
		(part): part is { type: "text"; text: string } =>
			typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text",
	);
	assert.ok(block);
	return block.text;
}

test("ephemeral sessions without both a session directory and file never register subagent", async () => {
	await withAgent(async (agentDir) => {
		await writeSettings(agentDir);
		for (const session of [{ file: "/unused/primary.jsonl" }, { dir: "/unused" }, {}]) {
			const { tools, emit } = createApi();
			await emit("session_start", { type: "session_start" }, context(session));
			assert.equal(tools.size, 0, `unexpected registration for ${JSON.stringify(session)}`);
		}
	});
});

test("subagent prompt advertises only opt-in capabilities", async () => {
	await withAgent(async (agentDir) => {
		await writeSettings(agentDir, {
			optIn: { description: "Opt-in only", packages: ["git:fixture/opt-in"], tools: ["opt_in_tool"] },
			automaticInherit: { description: "Inherited automatic", packages: ["git:fixture/inherited"], tools: [], loading: "inherit" },
			automaticAlways: { description: "Always automatic", packages: ["git:fixture/always"], tools: ["always_tool"], loading: "always" },
		});
		const { tools, emit } = createApi();
		await emit("session_start", { type: "session_start" }, context({ dir: "/unused", file: "/unused/primary.jsonl" }));
		const tool = tools.get("subagent");
		assert.ok(tool);
		const guidelines = tool.promptGuidelines ?? [];
		assert.deepEqual(
			guidelines.filter((guideline) => guideline.startsWith("Opt-in capabilities")),
			["Opt-in capabilities for `access.enable`: optIn: Opt-in only"],
		);
		const joined = guidelines.join("\n");
		assert.equal(joined.includes("automaticInherit"), false);
		assert.equal(joined.includes("automaticAlways"), false);
	});
});

test("tool execution returns structured errors, status payloads, and one start guidance block", async () => {
	await withAgent(async (agentDir) => {
		await writeSettings(agentDir, {
			blocked: { description: "Uninstalled fixture capability", packages: ["git:missing-profile/not-installed"], tools: ["fixture_tool"] },
		}, 0, 20);
		const { tools, sent, emit } = createApi();
		const ctx = context({ dir: "/unused", file: "/unused/primary.jsonl" });
		await emit("session_start", { type: "session_start" }, ctx);
		const tool = tools.get("subagent");
		assert.ok(tool);
		try {
			assert.match(tool.description, /Up to 20 jobs/);
			assert.ok(tool.prepareArguments);
			const job = { name: "Job", task: "Do work", model: "quick", context: "fresh", access: "inherit" };
			const batch = { action: "start", jobs: Array.from({ length: 20 }, () => job) };
			const oversized = { ...batch, jobs: [...batch.jobs, job] };
			assert.equal(Check(tool.parameters, batch), true);
			assert.equal(Check(tool.parameters, oversized), false);
			assert.deepEqual(tool.prepareArguments(batch), batch);
			assert.throws(() => tool.prepareArguments!(oversized), /\/jobs/);

			const error = await tool.execute("bad-status", { action: "status", jobId: "x" } as never, undefined, undefined, ctx);
			const errorDetails = { code: "invalid_input", message: 'Field "jobId" is not allowed for action "status".' };
			assert.equal(error.isError, true);
			assert.deepEqual(error.details, errorDetails);
			assert.deepEqual(JSON.parse(resultText(error.content)), errorDetails);

			const status = await tool.execute("status", { action: "status" } as never, undefined, undefined, ctx);
			const statusPayload = JSON.parse(resultText(status.content));
			assert.deepEqual(statusPayload, {
				capacity: { limit: 20, occupied: 0, available: 20 },
				active: [],
				unread: [],
			});
			assert.deepEqual(status.details, statusPayload);
			assert.equal(status.content.length, 1);

			const started = await tool.execute("start", {
				action: "start",
				jobs: [{ name: "Blocked", task: "Do work", model: "quick", context: "fresh", access: { enable: ["blocked"] } }],
			} as never, undefined, undefined, ctx);
			assert.equal(started.isError, undefined);
			assert.equal(started.content.length, 2);
			const payload = JSON.parse(resultText(started.content));
			assert.equal(payload.jobs.length, 1);
			assert.equal(payload.jobs[0].name, "Blocked");
			assert.equal(payload.jobs[0].state, "running");
			assert.equal(typeof payload.jobs[0].jobId, "string");
			assert.deepEqual(started.details, payload);
			assert.equal(
				started.content[1]?.type === "text" ? started.content[1].text : undefined,
				"End your turn now unless you already have other independent work to do. Doing no more work until subagents notify you is valid; do not invent work, poll, sleep, or check on subagents just to stay busy. Completion notices will wake you; call `result` only after the notice arrives.",
			);

			const deadline = Date.now() + 5000;
			while (sent.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
			assert.ok(sent.length > 0, "expected startup failure notice before teardown");
		} finally {
			await emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});
});

test("long-running reminders are visible steering messages that can wake the parent", async (t) => {
	await withAgent(async (agentDir) => {
		await writeSettings(agentDir, {}, 0.001);
		t.mock.method(RpcWorkerAdapter.prototype, "launch", (): WorkerHandle => {
			let finish!: (outcome: WorkerOutcome) => void;
			const done = new Promise<WorkerOutcome>((resolve) => { finish = resolve; });
			return {
				done,
				pid: undefined,
				async cancel() { finish({ kind: "cancelled", message: CANCELLED_MESSAGE }); },
			};
		});
		const { tools, sent, emit } = createApi();
		const ctx = context({ dir: agentDir, file: join(agentDir, "primary.jsonl") });
		try {
			await emit("session_start", { type: "session_start" }, ctx);
			const tool = tools.get("subagent");
			assert.ok(tool);
			const started = await tool.execute("start-reminder", {
				action: "start",
				jobs: [{ name: "Working", task: "Do work", model: "quick", context: "fresh", access: "inherit" }],
			} as never, undefined, undefined, ctx);
			assert.equal(started.isError, undefined);

			const deadline = Date.now() + 5000;
			while (sent.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
			const reminder = sent[0];
			assert.ok(reminder, "expected long-running reminder");
			assert.equal(reminder.message.customType, "pi-simple-subagents-reminder");
			assert.equal(reminder.message.display, true);
			assert.deepEqual(reminder.options, { triggerTurn: true, deliverAs: "steer" });
		} finally {
			await emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});
});

test("turn_end sends one steering nudge for an overdue completion without acknowledging it", async (t) => {
	await withAgent(async (agentDir) => {
		await writeSettings(agentDir, {
			blocked: { description: "Uninstalled fixture capability", packages: ["git:missing-profile/not-installed"], tools: ["fixture_tool"] },
		});
		const { tools, sent, emit } = createApi();
		let latestWidget: unknown;
		const ctx = context(
			{ dir: "/unused", file: "/unused/primary.jsonl" },
			{ mode: "tui", onWidget: (rows) => { latestWidget = rows; } },
		);
		let mono = 1000;
		t.mock.method(performance, "now", () => mono);
		const nudges = () => sent.filter(({ message }) => message.customType === "pi-simple-subagents-nudge");
		const turnEnd = (outcome: string, toolResults: unknown[] = [{}]) => ({ type: "turn_end", outcome, toolResults });
		try {
			await emit("session_start", { type: "session_start" }, ctx);
			const tool = tools.get("subagent");
			assert.ok(tool);
			const started = await tool.execute(
				"start-nudge",
				{
					action: "start",
					jobs: [{ name: "Blocked", task: "Do work", model: "quick", context: "fresh", access: { enable: ["blocked"] } }],
				} as never,
				undefined,
				undefined,
				ctx,
			);
			assert.equal(started.isError, undefined);
			const completion = () => sent.find(({ message }) => message.customType === "pi-simple-subagents");
			const deadline = Date.now() + 5000;
			while (!completion() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
			const notice = completion();
			assert.ok(notice, "expected startup failure completion notice");
			assert.deepEqual(notice.options, { triggerTurn: true, deliverAs: "followUp" });

			mono += 29_999;
			await emit("turn_end", turnEnd("completed"), ctx);
			assert.equal(nudges().length, 0, "must not nudge before 30 seconds");

			mono += 1;
			await emit("turn_end", turnEnd("completed", []), ctx);
			await emit("turn_end", turnEnd("aborted"), ctx);
			await emit("turn_end", turnEnd("error"), ctx);
			await emit("turn_end", turnEnd("completed"), { ...ctx, signal: AbortSignal.abort() });
			assert.equal(nudges().length, 0, "must not nudge on non-tool, aborted, or error turns");

			await emit("turn_end", turnEnd("completed"), ctx);
			assert.equal(nudges().length, 1);
			const nudge = nudges()[0]!;
			assert.deepEqual(nudge.message, {
				customType: "pi-simple-subagents-nudge",
				content: "Some subagents have finished. Let their completion notices come through before picking up more work.",
				display: false,
			});
			assert.deepEqual(nudge.options, { triggerTurn: true, deliverAs: "steer" });

			assert.equal(typeof latestWidget, "function");
			const widget = (latestWidget as () => { render(width: number): string[] })();
			const rows = widget.render(80);
			assert.equal(rows.length, 1);
			assert.match(rows[0]!, /^ \x1b\[38;2;80;87;91m○ \[quick\] Blocked · finished · \d+s total\x1b\[39m$/);
			const narrow = widget.render(14);
			assert.equal(narrow.length, 1);
			assert.equal(visibleWidth(narrow[0]!), 13);
			assert.match(stripTerminalSequences(narrow[0]!), /^ ○ \[quick\] B…$/);
			const widgetBeforeAck = latestWidget;
			// Even a custom message with a matching job ID must not acknowledge unless it is a completion.
			await emit("message_start", { message: { ...nudge.message, role: "custom", details: notice.message.details } }, ctx);
			assert.deepEqual(latestWidget, widgetBeforeAck, "nudge message_start must not acknowledge the completion");

			await emit("message_start", { message: { ...notice.message, role: "custom" } }, ctx);
			assert.equal(latestWidget, undefined, "observing the real completion must clear its widget row");
			await emit("turn_end", turnEnd("completed"), ctx);
			assert.equal(nudges().length, 1);
		} finally {
			await emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});
});
