import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { RpcClient, SessionManager, getPackageDir } from "@earendil-works/pi-coding-agent";
import { BASELINE_TOOLS, type InboxMessageRecord } from "../src/types.ts";
import { resolvePiCliPath } from "../src/worker.ts";
import { startFixtureProvider, type FixtureProvider } from "./fixtures/fixture-provider.mts";
// @ts-expect-error The Linux test helper is also used directly from Python via its JS CLI.
import { isAlive, listOwned, reapOwned } from "./fixtures/owned-processes.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "fixtures");
const extension = join(here, "..", "index.ts");
const cliPath = resolvePiCliPath(getPackageDir(), process.argv[1]);
const fixturePackage = join(fixtures, "fixture-package");
const hookPackage = join(fixtures, "hook-package");
const crashPackage = join(fixtures, "crash-package");
const guidance = "You can end your turn now; completion notices will wake you. Continue only if you already have other work. Don’t duplicate delegated tasks, sleep, or poll. Call `result` after the notice arrives.";
const ownerKey = "SIMPLE_SUBAGENT_TEST_OWNER";
const deadlineMs = 25_000;

type Identity = { pid: number; startTime: string };
type Launch = Identity & { worker: boolean };
type Message = Awaited<ReturnType<RpcClient["getMessages"]>>[number];
type ToolResult = Extract<Message, { role: "toolResult" }>;

async function readOptional(path: string) {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

async function readJsonIfPresent(path: string): Promise<unknown> {
	const text = await readOptional(path);
	if (text === undefined) return undefined;
	try { return JSON.parse(text); }
	catch (error) { throw new Error(`Invalid JSON in ${path}: ${text.slice(0, 350)}`, { cause: error }); }
}

const selected = { model: "fixture/fixture-alt", thinking: "xhigh", description: "Selected worker" };
const capability = (path: string, tool: string) => ({ description: tool, packages: [path], tools: [tool] });
const enabled = (source: string, ...extensions: string[]) => ({ source, extensions });

let interrupted: string | undefined;

class Scenario {
	readonly started = performance.now();
	readonly deadline = this.started + deadlineMs;
	readonly token = randomUUID();
	readonly home: string;
	readonly agent: string;
	readonly sessions: string;
	readonly cwd: string;
	readonly launchFile: string;
	readonly events: string[] = [];
	provider?: FixtureProvider;
	client?: RpcClient;
	primary?: Identity;

	constructor(readonly name: string, readonly root: string) {
		this.home = join(root, "home");
		this.agent = join(root, "agent");
		this.sessions = join(root, "sessions");
		this.cwd = join(root, "checkout");
		this.launchFile = join(root, "launches.jsonl");
	}

	async configure(options: { packages?: unknown[]; capabilities?: Record<string, unknown>; indirectMcp?: boolean; workerModel?: typeof selected } = {}) {
		this.provider = await startFixtureProvider({ scenario: this.name });
		await Promise.all([this.home, this.sessions, this.cwd, join(this.agent, "pi-simple-subagents")]
			.map((path) => mkdir(path, { recursive: true })));
		const models = ["fixture-model", "fixture-alt"].map((id) => ({
			id, name: id, reasoning: true, thinkingLevelMap: { xhigh: "xhigh" }, contextWindow: 128000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}));
		await Promise.all([
			writeFile(join(this.cwd, "fixture.txt"), "alpha fixture\n"),
			writeFile(join(this.cwd, "private.txt"), "fixture secret\n"),
			writeFile(join(this.agent, "models.json"), JSON.stringify({ providers: { fixture: {
				baseUrl: `http://127.0.0.1:${this.provider.port}/v1`, apiKey: "fixture-key", api: "openai-completions", models,
			} } })),
			writeFile(join(this.agent, "settings.json"), JSON.stringify({ packages: options.packages ?? [] })),
			writeFile(join(this.agent, "pi-simple-subagents", "settings.json"), JSON.stringify({
				models: { quick: options.workerModel ?? selected }, capabilities: options.capabilities ?? {}, longRunningReminderMinutes: 0,
			})),
		]);
		if (options.indirectMcp) await writeFile(join(this.agent, "mcp.json"), JSON.stringify({
			mcpServers: { fixture: { command: process.execPath, args: [join(fixtures, "fixture-mcp.mjs")] } },
		}));
	}

	async launch(options: { tools?: string; extensions?: string[]; env?: Record<string, string> } = {}) {
		assert.ok(cliPath, "could not resolve installed Pi CLI");
		const preload = join(fixtures, "pi-launch-log.cjs");
		const client = this.client = new RpcClient({
			cliPath, cwd: this.cwd, provider: "fixture", model: "fixture-model",
			env: {
				HOME: this.home, XDG_CONFIG_HOME: join(this.home, ".config"), XDG_DATA_HOME: join(this.home, ".local", "share"),
				SIMPLE_SUBAGENT_HOLD_TTL_MS: "60000",
				XDG_CACHE_HOME: join(this.home, ".cache"),
				PI_SIMPLE_SUBAGENTS_WORKER: "", PI_SIMPLE_SUBAGENTS_OWNER: "", PI_SIMPLE_SUBAGENTS_CLI: "",
				PSS_TEST_INBOX_GATE_DIR: "", PSS_TEST_MARKER_DIR: "",
				[ownerKey]: this.token, NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
				PSS_TEST_PI_CLI: cliPath, PSS_TEST_LAUNCH_LOG: this.launchFile,
				...options.env,
			},
			args: ["--agent-dir", this.agent, "--session-dir", this.sessions, "--session-id", "primary",
				"--approve", "--offline", "--thinking", "minimal", "-e", extension,
				...(options.tools ? ["--tools", options.tools] : []),
				...(options.extensions ?? []).flatMap((path) => ["-e", path])],
		});
		client.onEvent((event) => {
			if (event.type === "message_update") return;
			this.events.push(event.type);
			if (this.events.length > 16) this.events.shift();
		});
		await this.step("start Pi RPC", () => client.start(), false);
		const primary = (await this.launches()).find((entry) => !entry.worker);
		assert.ok(primary, "primary did not record its process identity");
		this.primary = primary;
		const state = await this.step("get initial primary state", () => client.getState());
		assert.ok(state.sessionFile);
		return { client, sessionId: state.sessionId, sessionFile: state.sessionFile };
	}

	async launches(): Promise<Launch[]> {
		return ((await readOptional(this.launchFile)) ?? "").split("\n").filter(Boolean).map((line) => JSON.parse(line));
	}

	checkProgress(label: string, checkPrimary = true) {
		if (interrupted) throw new Error(`Interrupted by ${interrupted} during ${label}`);
		this.provider?.assertHealthy();
		if (checkPrimary && this.primary && !isAlive(this.primary)) throw new Error(`Pi RPC exited during ${label}`);
		if (performance.now() >= this.deadline) throw new Error(`Scenario deadline exceeded while ${label}`);
	}

	async step<T>(label: string, action: () => Promise<T>, checkPrimary = true): Promise<T> {
		this.checkProgress(label, checkPrimary);
		const stop = new AbortController();
		const watchdog = async () => {
			for (;;) {
				await delay(40, undefined, { signal: stop.signal });
				this.checkProgress(label, checkPrimary);
			}
		};
		try {
			return await Promise.race([action(), watchdog()]);
		} catch (error) {
			// Prefer the original fixture failure to a secondary RPC/protocol error.
			this.checkProgress(label, checkPrimary);
			throw new Error(`${label}: ${error}`, { cause: error });
		} finally {
			stop.abort();
		}
	}

	async wait<T>(label: string, probe: () => Promise<T | undefined>): Promise<T> {
		for (;;) {
			const result = await this.step(`waiting for ${label}`, probe);
			if (result !== undefined) return result;
			await delay(40);
		}
	}

	async messages() { return this.client!.getMessages(); }
	async prompt(text: string) { await this.step(`prompt ${text.slice(0, 100)}`, () => this.client!.prompt(text)); }

	async startedJob(after = 0) {
		return this.wait("structured start result", async () => {
			const message = subagentResults((await this.messages()).slice(after))[0];
			if (!message) return;
			assert.equal(message.isError, false, JSON.stringify(message.content));
			const [payload] = message.content;
			assert.equal(payload?.type, "text");
			if (payload.type !== "text") throw new Error("Missing start JSON");
			const result = JSON.parse(payload.text) as { jobs: { jobId: string; name: string }[] };
			assert.equal(result.jobs?.length, 1);
			const [job] = result.jobs;
			assert.ok(job?.jobId);
			return { message, result, job };
		});
	}

	async inbox(sessionId: string, jobId: string, read?: boolean): Promise<InboxMessageRecord> {
		return this.wait(`saved inbox record ${jobId}${read === undefined ? "" : ` (read=${read})`}`, async () => {
			const data = await readJsonIfPresent(join(this.agent, "pi-simple-subagents", "inbox", `${sessionId}.json`));
			if (data === undefined) return;
			assert.ok(data && typeof data === "object" && !Array.isArray(data), "invalid inbox shape");
			const record = (data as Record<string, InboxMessageRecord>)[jobId];
			if (!Object.hasOwn(data, jobId)) return;
			assert.ok(record && ["completed", "failed", "cancelled"].includes(record.outcome) &&
				typeof record.read === "boolean" && typeof record.message === "string", "invalid inbox record");
			if (read === undefined || record.read === read) return record;
		});
	}

	async answer(jobId: string, outcome: InboxMessageRecord["outcome"]) {
		return this.wait(`notice and collected ${outcome} result ${jobId}`, async () => {
			const messages = await this.messages();
			for (const result of subagentResults(messages)) {
				const details = result.details as { jobId?: string; outcome?: string } | null | undefined;
				if (details?.jobId !== jobId || typeof details.outcome !== "string") continue;
				assert.equal(details.outcome, outcome);
				assert.equal(notices(messages, jobId).length, 1);
				const followUp = messages.slice(messages.indexOf(result) + 1).find((message) => message.role === "assistant" &&
					message.content.some((part) => part.type === "text" && part.text.startsWith(`PRIMARY_RESULT:${outcome}:`)));
				if (followUp) return result;
			}
		});
	}

	workers(from = 0) {
		return this.provider!.requests.slice(from).filter((r) => r.text.includes("Delegated task:") && !r.tools.includes("subagent"));
	}

	diagnostic() {
		const recent = this.provider?.requests.slice(-4).map((r) => ({
			model: r.model, tools: r.tools, tail: r.text.slice(-350), results: r.toolResults.slice(-2).map((s) => s.slice(0, 200)),
		}));
		return `recent provider requests: ${JSON.stringify(recent ?? [])}\nrecent RPC events: ${this.events.join(", ")}\nPi stderr tail: ${this.client?.getStderr().slice(-900) ?? ""}`;
	}

	async cleanup() {
		const errors: unknown[] = [];
		try {
			// Give only the primary a graceful window, so it can cancel its own workers first.
			const primary = this.primary ?? (await this.launches()).find((entry) => !entry.worker);
			if (primary && (await listOwned(this.token)).some((p: Identity) => p.pid === primary.pid && p.startTime === primary.startTime) && isAlive(primary)) {
				try { process.kill(primary.pid, "SIGTERM"); }
				catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
				const end = performance.now() + 1200;
				while (isAlive(primary) && performance.now() < end) await delay(30);
			}
		} catch (error) { errors.push(error); }
		try { await reapOwned(this.token, { graceMs: 800, killMs: 800 }); }
		catch (error) { errors.push(error); }
		try {
			if (this.provider) {
				const stop = new AbortController();
				try {
					await Promise.race([this.provider.close(), delay(1000, undefined, { signal: stop.signal }).then(() => {
						throw new Error("fixture provider did not close");
					})]);
				} finally { stop.abort(); }
			}
		} catch (error) { errors.push(error); }
		if (errors.length) throw new AggregateError(errors, "RPC teardown failed");
	}
}

function subagentResults(messages: Message[]): ToolResult[] {
	return messages.filter((m): m is ToolResult => m.role === "toolResult" && m.toolName === "subagent");
}

function notices(messages: Message[], jobId: string) {
	return messages.filter((m) => m.role === "custom" && JSON.stringify(m.content).includes(`(${jobId})`));
}

function scopeTask(calls: [string, Record<string, unknown>][]) {
	return `scope-tools ${JSON.stringify(calls)}`;
}

function shellArg(value: string) { return `'${value.replaceAll("'", `'\\''`)}'`; }

const scenarios: Record<string, (s: Scenario) => Promise<void>> = {
	async "happy-path"(s) {
		await s.configure();
		const { sessionId, sessionFile } = await s.launch();
		await s.prompt("delegate-primary type=scout context=fresh task=echo-tools");
		const { message, result, job } = await s.startedJob();
		assert.deepEqual(message.details, result);
		assert.equal(message.content.length, 2);
		assert.deepEqual(message.content[1], { type: "text", text: guidance });
		assert.equal(job.name, "Fixture scout");
		await s.answer(job.jobId, "completed");
		const record = await s.inbox(sessionId, job.jobId, true);
		assert.match(record.message, /MODEL=fixture-alt EFFORT=xhigh/);
		const [worker] = s.workers();
		assert.ok(worker);
		assert.equal(worker.model, "fixture-alt");
		assert.equal(worker.reasoningEffort, "xhigh");
		assert.deepEqual([...worker.tools].sort(), [...BASELINE_TOOLS].sort());
		const forks = (await SessionManager.list(s.cwd, s.sessions)).filter((info) => info.parentSessionPath === sessionFile);
		assert.deepEqual(forks.map((info) => info.name), ["SUBAGENT: Fixture scout"]);
	},

	async "guarded-dispatch"(s) {
		await s.configure({
			packages: [enabled(fixturePackage, "tools.mjs", "other.mjs")],
			capabilities: { lookups: capability(fixturePackage, "fixture_lookup"), other: capability(fixturePackage, "fixture_other") },
		});
		const { sessionId } = await s.launch();
		const access = JSON.stringify({ read: ["**", "!private.txt", "!fixture.txt"], write: ["fixture.txt"], enable: ["lookups", "other"] });
		const calls = scopeTask([
			["fixture_lookup", {}], ["fixture_other", {}], ["read", { path: "private.txt" }],
			["edit", { path: "fixture.txt", edits: [{ oldText: "alpha", newText: "beta" }] }],
		]);
		await s.prompt(`delegate-primary type=edit scopes=${access} task=${calls}`);
		const { job } = await s.startedJob();
		const record = await s.inbox(sessionId, job.jobId);
		assert.equal(record.outcome, "completed", record.message);
		const expected = [...BASELINE_TOOLS, "fixture_lookup", "fixture_other"].sort();
		assert.deepEqual(s.workers()[0]?.tools.slice().sort(), expected);
		const [lookup, other, denied, edit] = JSON.parse(record.message) as string[];
		assert.deepEqual(JSON.parse(lookup!), expected);
		assert.equal(other, "other"); // Registered at resources_discover in Pi, not at factory time.
		assert.match(denied!, /outside this job’s file grants/);
		assert.doesNotMatch(denied!, /fixture secret/);
		assert.match(edit!, /successfully/i);
		assert.equal(await readFile(join(s.cwd, "fixture.txt"), "utf8"), "beta fixture\n");
	},

	async "inherited-access"(s) {
		await s.configure({ packages: [enabled(fixturePackage, "tools.mjs", "other.mjs")], indirectMcp: true });
		const optional = join(s.root, "optional.mjs");
		await writeFile(optional, `export default function (pi) {
 if (process.env.PI_SIMPLE_SUBAGENTS_WORKER) throw new Error('optional extension unavailable in workers');
 pi.registerTool({ name: 'fixture_optional', label: 'optional', description: 'optional', parameters: {type:'object', properties:{}}, execute: async () => ({content:[]}) });
}`);
		const { sessionId } = await s.launch({
			extensions: [optional], tools: "subagent,read,ls,codemode,fixture_lookup,fixture_primary_only,fixture_optional",
		});
		await s.prompt("inherited history marker");
		const prior = await s.wait("earlier assistant response", async () => {
			const messages = await s.messages();
			return messages.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes("PLAIN_TOOLS=")) ? messages.length : undefined;
		});
		await s.prompt(`delegate-primary type=full context=inherit task=${scopeTask([
			["fixture_lookup", {}], ["codemode", { code: 'return await tools.ls({path:"."})' }],
		])}`);
		const { job } = await s.startedJob(prior);
		const record = await s.inbox(sessionId, job.jobId);
		assert.equal(record.outcome, "completed", record.message);
		const [worker] = s.workers();
		assert.ok(worker);
		assert.deepEqual(worker.tools.slice().sort(), ["codemode", "fixture_lookup", "ls", "read"]);
		assert.match(worker.text, /inherited history marker/);
		assert.match(worker.text, /Unavailable: fixture_optional, fixture_primary_only/);
		const [fileBacked, builtIn] = JSON.parse(record.message) as string[];
		assert.ok(JSON.parse(fileBacked!).includes("fixture_lookup"), fileBacked);
		assert.match(builtIn!, /fixture\.txt/);
		// The configured MCP is indirect: callable through the parent's codemode, not an inherited active tool.
		await s.answer(job.jobId, "completed");
		await s.prompt("codemode-mcp");
		await s.wait("parent codemode dispatch to indirect MCP", async () => {
			const messages = await s.messages();
			return messages.some((m) => m.role === "toolResult" && m.toolName === "codemode" && JSON.stringify(m.content).includes("pong fixture")) ? true : undefined;
		});
	},

	async "startup-rejection"(s) {
		await s.configure({
			workerModel: { ...selected, model: "fixture/fixture-model", thinking: "low" },
			packages: [enabled(hookPackage, "index.mjs"), enabled(fixturePackage, "tools.mjs")],
			capabilities: { hook: capability(hookPackage, "hook_marker"), lookups: capability(fixturePackage, "fixture_missing") },
		});
		const { sessionId } = await s.launch();
		for (const [access, task, expected] of [
			["hook", "echo-tools force-model-at-request", /Configured worker model is fixture\/fixture-model, but the selected model is fixture\/fixture-alt/],
			["lookups", "echo-tools missing-required-tool", /fixture_missing/],
		] as const) {
			const prior = (await s.step("read primary history", () => s.messages())).length;
			await s.prompt(`delegate-primary scopes={"enable":["${access}"]} task=${task}`);
			const { job } = await s.startedJob(prior);
			const record = await s.inbox(sessionId, job.jobId);
			assert.equal(record.outcome, "failed", record.message);
			assert.match(record.message, expected);
			await s.answer(job.jobId, "failed");
			await s.wait("primary idle after collecting startup rejection", async () => !(await s.client!.getState()).isStreaming ? true : undefined);
			assert.deepEqual(s.provider!.requests.filter((request) => request.kind === "worker" || request.text.includes("Delegated task:")), [],
				"startup rejection must not prompt or retry on another model");
		}
	},

	async "session-switch"(s) {
		await s.configure();
		const destination = SessionManager.create(s.cwd, s.sessions);
		destination.appendMessage({ role: "user", content: "destination session marker", timestamp: Date.now() });
		const { client, sessionId, sessionFile } = await s.launch({ tools: "subagent,bash" });
		const ready = join(s.root, "worker-hold.json");
		const command = [process.execPath, join(fixtures, "hold.mjs"), ready].map(shellArg).join(" ");
		await s.prompt(`delegate-primary type=full task=${scopeTask([["bash", { command }]])}`);
		const { job } = await s.startedJob();
		const hold = await s.wait("worker hold readiness", async () => await readJsonIfPresent(ready) as Identity | undefined);
		assert.ok(isAlive(hold), "worker was not blocked before committing session switch");
		await s.wait("idle primary with live worker", async () => !(await client.getState()).isStreaming ? true : undefined);
		assert.equal((await s.step("commit session switch", () => client.switchSession(destination.getSessionFile()!))).cancelled, false);
		const record = await s.inbox(sessionId, job.jobId);
		assert.equal(record.outcome, "cancelled");
		assert.equal(record.read, false);
		await s.wait("owned worker hold gone after switch", async () => !isAlive(hold) ? true : undefined);
		await s.prompt("destination still responds");
		const messages = await s.wait("destination's own assistant turn", async () => {
			const history = await client.getMessages();
			return history.some((message) => message.role === "assistant" &&
				message.content.some((part) => part.type === "text" && part.text.startsWith("PLAIN_TOOLS="))) ? history : undefined;
		});
		assert.match(JSON.stringify(messages), /destination session marker/);
		assert.equal(notices(messages, job.jobId).length, 0);
		assert.equal((await s.step("reopen outgoing session", () => client.switchSession(sessionFile))).cancelled, false);
		assert.equal(notices(await s.step("read reopened history", () => client.getMessages()), job.jobId).length, 0);
		assert.equal((await s.inbox(sessionId, job.jobId)).read, false);
	},

	async "detached-cleanup"(s) {
		await s.configure({
			packages: [enabled(crashPackage, "index.mjs")],
			capabilities: { crash: capability(crashPackage, "fixture_never") },
		});
		const ready = join(s.root, "detached-hold.json");
		const { sessionId } = await s.launch({ env: { PSS_FIXTURE_CRASH_PID_FILE: ready } });
		await s.prompt('delegate-primary scopes={"enable":["crash"]} task=echo-tools must-not-dispatch');
		const { job } = await s.startedJob();
		const hold = await s.wait("detached crash child readiness", async () => await readJsonIfPresent(ready) as Identity | undefined);
		assert.ok(hold.pid > 1 && /^\d+$/.test(hold.startTime));
		const record = await s.inbox(sessionId, job.jobId);
		assert.equal(record.outcome, "failed");
		assert.match(record.message, /fixture initialization failed|Worker failed to start|Failed to load/i);
		assert.equal(isAlive(hold), false, "detached child must already be gone when the startup failure is published");
		assert.deepEqual(s.workers(), [], "failed startup must not dispatch the task");
		await s.answer(job.jobId, "failed");
	},
};

async function main() {
	const { values } = parseArgs({ options: { scenario: { type: "string", multiple: true }, list: { type: "boolean" } } });
	const names = Object.keys(scenarios);
	if (values.list) { console.log(names.join("\n")); return; }
	const filters = values.scenario ?? [];
	for (const name of filters) if (!Object.hasOwn(scenarios, name)) throw new Error(`Unknown RPC scenario ${JSON.stringify(name)}; use --list`);
	const requested = filters.length ? names.filter((name) => filters.includes(name)) : names;
	const interrupt = (signal: string) => { interrupted ??= signal; };
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", interrupt);
	const start = performance.now();
	let total = 0;
	try {
		for (const name of requested) {
			const s = new Scenario(name, await mkdtemp(join(tmpdir(), `pss-rpc-${name}-`)));
			console.log(`RPC ${name}`);
			let failed = false;
			try {
				await scenarios[name]!(s);
				s.checkProgress("finishing scenario");
			} catch (error) {
				failed = true;
				console.error(`FAIL ${name}:`, error, `\n${s.diagnostic()}`);
			} finally {
				try { await s.cleanup(); }
				catch (error) { failed = true; console.error(`FAIL ${name} cleanup:`, error); }
				const launches = await s.launches().catch((error) => {
					failed = true; console.error(`FAIL ${name} launch log:`, error); return [];
				});
				total += launches.length;
				console.log(`${failed ? "FAILED" : "PASS"} ${name}: ${launches.length} Pi launches, ${((performance.now() - s.started) / 1000).toFixed(2)}s`);
				if (process.env.PSS_KEEP) console.log(`Kept ${s.root}`);
				else await rm(s.root, { recursive: true, force: true });
			}
			if (failed || interrupted) { process.exitCode = 1; break; }
		}
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
		console.log(`RPC total: ${total} Pi launches, ${((performance.now() - start) / 1000).toFixed(2)}s`);
	}
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
