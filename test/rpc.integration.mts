import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { RpcClient, SessionManager, getPackageDir } from "@earendil-works/pi-coding-agent";
import { BASELINE_TOOLS, type InboxMessageRecord } from "../src/types.ts";
import { resolvePiCliPath, resolvePiSdkEntry } from "../src/worker.ts";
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
const hookOnlyPackage = join(fixtures, "hook-only-package");
const disabledPackage = join(fixtures, "disabled-package");
const collisionInitialPackage = join(fixtures, "collision-initial-package");
const collisionDiscoverPackage = join(fixtures, "collision-discover-package");
const dedupePackage = join(fixtures, "dedupe-package");
const failingExtensionPackage = join(fixtures, "failing-extension-package");
const builtinCollisionPackage = join(fixtures, "builtin-collision-package");
const inheritedCollisionAPackage = join(fixtures, "inherited-collision-a-package");
const inheritedCollisionBPackage = join(fixtures, "inherited-collision-b-package");
const guidance = "End your turn now unless you already have other independent work to do. Doing no more work until subagents notify you is valid; do not invent work, poll, sleep, or check on subagents just to stay busy. Completion notices will wake you; call `result` only after the notice arrives.";
const ownerKey = "SIMPLE_SUBAGENT_TEST_OWNER";
const deadlineMs = 25_000;

type Identity = { pid: number; startTime: string };
type Launch = Identity & { worker: boolean; entry: string };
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

async function lineCount(path: string): Promise<number> {
	const text = await readOptional(path);
	return text ? text.split("\n").filter(Boolean).length : 0;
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
	deadline = this.started + deadlineMs;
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

	async configure(options: { packages?: unknown[]; capabilities?: Record<string, unknown>; workerModel?: typeof selected; maxActiveWorkers?: number } = {}) {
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
				maxActiveWorkers: options.maxActiveWorkers ?? 5,
			})),
		]);
	}

	async launch(options: { tools?: string; extensions?: string[]; env?: Record<string, string>; noExtensions?: boolean; trusted?: boolean; extensionPath?: string } = {}) {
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
				...(options.noExtensions ? ["--no-extensions"] : []),
				options.trusted === false ? "--no-approve" : "--approve", "--offline", "--thinking", "minimal",
				"-e", options.extensionPath ?? extension,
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

	extendDeadline(ms: number) {
		this.deadline = this.started + ms;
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

	async callSubagent(action: "start" | "status" | "result" | "cancel", args: Record<string, unknown> = {}) {
		const after = (await this.messages()).length;
		await this.prompt(`subagent-call ${action} ${JSON.stringify(args)}`);
		return this.wait(`subagent ${action} tool result`, async () =>
			subagentResults((await this.messages()).slice(after))[0]);
	}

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

function firstText(result: ToolResult): string {
	const block = result.content.find((part): part is { type: "text"; text: string } => part.type === "text");
	assert.ok(block, JSON.stringify(result.content));
	return block.text;
}

function payloadOf(result: ToolResult): Record<string, any> {
	assert.notEqual(result.isError, true, firstText(result));
	const payload = JSON.parse(firstText(result));
	assert.ok(payload && typeof payload === "object" && !Array.isArray(payload));
	return payload;
}

function notices(messages: Message[], jobId: string) {
	return messages.filter((m) => m.role === "custom" && JSON.stringify(m.content).includes(`(${jobId})`));
}

function scopeTask(calls: [string, Record<string, unknown>][]) {
	return `scope-tools ${JSON.stringify(calls)}`;
}

function shellArg(value: string) { return `'${value.replaceAll("'", `'\\''`)}'`; }

async function delegate(s: Scenario, spec: string) {
	const prior = (await s.messages()).length;
	await s.prompt(`delegate-primary ${spec}`);
	return s.startedJob(prior);
}

async function parentActiveTools(s: Scenario): Promise<string[]> {
	await s.prompt("probe-active-tools");
	await s.wait("primary PLAIN_TOOLS response", async () => {
		const messages = await s.messages();
		return messages.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes("PLAIN_TOOLS=")) ? true : undefined;
	});
	const request = [...s.provider!.requests].reverse().find((r) => r.kind === "primary" && r.text.includes("probe-active-tools"));
	assert.ok(request, "missing primary probe request");
	return request.tools.filter((name) => name !== "subagent").sort();
}

async function makeHookOnlyPackage(root: string, name: string, label: string): Promise<string> {
	const dir = join(root, name);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "package.json"), JSON.stringify({
		name: `pss-${name}`, type: "module", pi: { extensions: ["./index.mjs"] },
	}));
	await writeFile(join(dir, "index.mjs"), `import { appendFile } from "node:fs/promises";

export default function (pi) {
	pi.on("session_start", async () => {
		const marker = process.env.PSS_HOOK_ONLY_MARKER;
		if (!marker) return;
		const origin = process.env.PI_SIMPLE_SUBAGENTS_WORKER ? "worker" : "parent";
		await appendFile(marker, origin + ":" + ${JSON.stringify(label)} + "\\n", "utf8");
	});
}
`);
	return dir;
}

async function markerLines(path: string): Promise<string[]> {
	return ((await readOptional(path)) ?? "").split("\n").filter(Boolean);
}

const scenarios: Record<string, (s: Scenario) => Promise<void>> = {
	async "happy-path"(s) {
		// The automatic zero-tool failure is inherited-only, so it does not affect
		// the explicit happy-path worker sharing this parent launch.
		await s.configure({
			packages: [failingExtensionPackage],
			capabilities: {
				failingZero: { description: "Automatic zero-tool failure", packages: [failingExtensionPackage], tools: [], loading: "inherit" },
			},
		});
		const { sessionId, sessionFile } = await s.launch({ noExtensions: true });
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
		assert.equal((await s.launches()).filter((entry) => entry.worker).length, 1);
		assert.equal(worker.model, "fixture-alt");
		assert.equal(worker.reasoningEffort, "xhigh");
		assert.deepEqual([...worker.tools].sort(), [...BASELINE_TOOLS].sort());
		const forks = (await SessionManager.list(s.cwd, s.sessions)).filter((info) => info.parentSessionPath === sessionFile);
		assert.deepEqual(forks.map((info) => info.name), ["SUBAGENT: Fixture scout"]);

		const workerRequestsBefore = s.workers().length;
		const workerLaunchesBefore = (await s.launches()).filter((entry) => entry.worker).length;
		const { job: failingJob } = await delegate(s, "type=full task=echo-tools");
		const failed = await s.inbox(sessionId, failingJob.jobId);
		assert.equal(failed.outcome, "failed", failed.message);
		assert.match(failed.message, /zero-tool fixture initialization exploded|throws\.mjs/i);
		assert.doesNotMatch(failed.message, /No enabled extension entries/i);
		assert.equal(s.workers().length, workerRequestsBefore, "automatic zero-tool failure must not prompt the worker");
		assert.equal((await s.launches()).filter((entry) => entry.worker).length, workerLaunchesBefore + 1,
			"automatic zero-tool load failure must not retry");
		await s.answer(failingJob.jobId, "failed");
	},

	async "guarded-dispatch"(s) {
		await s.configure({
			packages: [enabled(fixturePackage, "tools.mjs", "other.mjs")],
			capabilities: {
				lookups: capability(fixturePackage, "fixture_lookup"),
				other: capability(fixturePackage, "fixture_other"),
				alwaysTool: { description: "Always lookup", packages: [fixturePackage], tools: ["fixture_lookup"], loading: "always" },
			},
		});
		const { sessionId } = await s.launch({ tools: "subagent,read,ls" });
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
		await s.answer(job.jobId, "completed");

		// Loading an always capability adds its entries in inherited access but no tool grants.
		const inherited = await delegate(s, "type=full task=echo-tools");
		const inheritedRecord = await s.inbox(sessionId, inherited.job.jobId);
		assert.equal(inheritedRecord.outcome, "completed", inheritedRecord.message);
		assert.deepEqual(s.workers().at(-1)!.tools.slice().sort(), ["ls", "read"]);
		await s.answer(inherited.job.jobId, "completed");

		// In object-form access, the automatic capability grants its listed tool.
		const automatic = await delegate(s, "type=scout task=echo-tools");
		const automaticRecord = await s.inbox(sessionId, automatic.job.jobId);
		assert.equal(automaticRecord.outcome, "completed", automaticRecord.message);
		assert.deepEqual(s.workers().at(-1)!.tools.slice().sort(), [...BASELINE_TOOLS, "fixture_lookup"].sort());
		await s.answer(automatic.job.jobId, "completed");
		assert.equal((await s.launches()).filter((entry) => entry.worker).length, 3);
	},

	async "hook-only-policy"(s) {
		const marker = join(s.root, "hook-only.marker");
		const omittedPackage = await makeHookOnlyPackage(s.root, "hook-omitted", "omitted");
		const inheritedPackage = await makeHookOnlyPackage(s.root, "hook-inherited", "inherit");
		const alwaysPackage = await makeHookOnlyPackage(s.root, "hook-always", "always");
		await s.configure({
			packages: [omittedPackage, inheritedPackage, alwaysPackage],
			capabilities: {
				omitted: { description: "Hook only omitted", packages: [omittedPackage], tools: [] },
				inherited: { description: "Hook only inherited", packages: [inheritedPackage], tools: [], loading: "inherit" },
				always: { description: "Hook only always", packages: [alwaysPackage], tools: [], loading: "always" },
			},
		});
		const { sessionId } = await s.launch({ noExtensions: true, env: { PSS_HOOK_ONLY_MARKER: marker } });
		const baseline = [...BASELINE_TOOLS].sort();
		const counts = async () => {
			const lines = await markerLines(marker);
			assert.ok(lines.every((line) => line.startsWith("worker:")), `parent must not load worker hook packages: ${lines.join(",")}`);
			return {
				omitted: lines.filter((line) => line === "worker:omitted").length,
				inherit: lines.filter((line) => line === "worker:inherit").length,
				always: lines.filter((line) => line === "worker:always").length,
			};
		};
		const run = async (spec: string, delta: { omitted: number; inherit: number; always: number }, expectedTools: string[]) => {
			const before = await counts();
			const beforeWorkers = s.workers().length;
			const { job } = await delegate(s, spec);
			const record = await s.inbox(sessionId, job.jobId);
			assert.equal(record.outcome, "completed", record.message);
			await s.answer(job.jobId, "completed");
			const after = await counts();
			assert.deepEqual({
				omitted: after.omitted - before.omitted,
				inherit: after.inherit - before.inherit,
				always: after.always - before.always,
			}, delta, `hook-only marker delta for ${spec}`);
			assert.equal(s.workers().length, beforeWorkers + 1);
			assert.deepEqual(s.workers().at(-1)!.tools.slice().sort(), expectedTools);
		};

		// Object form: only loading: always is automatic; context does not affect loading.
		await run("type=scout context=inherit task=echo-tools", { omitted: 0, inherit: 0, always: 1 }, baseline);
		// Manual opt-in to loading: inherit; explicitly enabling the automatic capability does not duplicate it.
		await run(`type=scout scopes=${JSON.stringify({ read: ["**"], enable: ["inherited", "always"] })} task=echo-tools`,
			{ omitted: 0, inherit: 1, always: 1 }, baseline);
		const inheritedTools = await parentActiveTools(s);
		// Inherited access: both loading: inherit and loading: always load automatically and grant no tools.
		await run("type=full task=echo-tools", { omitted: 0, inherit: 1, always: 1 }, inheritedTools);
		const totals = await counts();
		assert.deepEqual(totals, { omitted: 0, inherit: 2, always: 3 });
		assert.equal((await s.launches()).filter((entry) => entry.worker).length, 3);
	},

	async "collisions-and-dedupe"(s) {
		const hookMarker = join(s.root, "hook-only.marker");
		const disabledMarker = join(s.root, "disabled.marker");
		const dedupeMarker = join(s.root, "dedupe.marker");
		await s.configure({
			packages: [
				collisionInitialPackage,
				collisionDiscoverPackage,
				dedupePackage,
				inheritedCollisionBPackage,
				{ source: disabledPackage, extensions: [] },
			],
			capabilities: {
				collisionInitial: { description: "Initial collision", packages: [collisionInitialPackage], tools: [] },
				collisionDiscover: { description: "Discover collision", packages: [collisionDiscoverPackage], tools: [] },
				dedupeAuto: { description: "Dedupe automatic", packages: [dedupePackage], tools: ["fixture_dedupe"], loading: "always" },
				dedupeExplicit: { description: "Dedupe explicit", packages: [dedupePackage], tools: [] },
				disabled: { description: "Disabled package", packages: [disabledPackage], tools: [] },
				projectHook: { description: "Untrusted project hook", packages: [hookOnlyPackage], tools: [] },
				inheritedSearchB: { description: "Inherited search entry B", packages: [inheritedCollisionBPackage], tools: [], loading: "inherit" },
			},
		});
		await mkdir(join(s.cwd, ".pi"), { recursive: true });
		await writeFile(join(s.cwd, ".pi", "settings.json"), JSON.stringify({ packages: [hookOnlyPackage] }));
		// Untrusted project settings are ignored, while user-scoped agent packages still work.
		// Entry A is loaded only in the parent (with its search tool active); the
		// package-enabled entry B stays unloaded in the parent (--no-extensions)
		// and enters workers only through the inheritedSearchB capability below.
		const { sessionId } = await s.launch({
			noExtensions: true,
			trusted: false,
			tools: "subagent,search",
			extensions: [join(inheritedCollisionAPackage, "index.mjs")],
			env: { PSS_HOOK_ONLY_MARKER: hookMarker, PSS_DISABLED_MARKER: disabledMarker, PSS_DEDUPE_MARKER: dedupeMarker },
		});
		const workerLaunches = async () => (await s.launches()).filter((entry) => entry.worker).length;
		const initialPkg = await realpath(collisionInitialPackage);
		const initialFirst = join(initialPkg, "first.mjs");
		const initialSecond = join(initialPkg, "second.mjs");

		const initialBefore = await workerLaunches();
		const initial = await delegate(s, `type=scout scopes=${JSON.stringify({ read: ["**"], enable: ["collisionInitial"] })} task=echo-tools`);
		const initialRecord = await s.inbox(sessionId, initial.job.jobId);
		assert.equal(initialRecord.outcome, "failed", initialRecord.message);
		assert.ok(initialRecord.message.includes("fixture_collision_initial"), `missing collision tool name: ${initialRecord.message}`);
		assert.ok(initialRecord.message.includes(initialFirst), `missing first collision path: ${initialRecord.message}`);
		assert.ok(initialRecord.message.includes(initialSecond), `missing second collision path: ${initialRecord.message}`);
		const initialOrdered = [initialFirst, initialSecond].sort();
		assert.ok(initialRecord.message.indexOf(initialOrdered[0]!) < initialRecord.message.indexOf(initialOrdered[1]!),
			"conflicting entry IDs should be reported in a stable order");
		assert.equal(s.workers().length, 0, "collision must not prompt the worker");
		assert.equal(await workerLaunches(), initialBefore + 1, "collision must not retry");
		await s.answer(initial.job.jobId, "failed");

		const discoverBefore = await workerLaunches();
		const discover = await delegate(s, `type=scout scopes=${JSON.stringify({ read: ["**"], enable: ["collisionDiscover"] })} task=echo-tools`);
		const discoverRecord = await s.inbox(sessionId, discover.job.jobId);
		assert.equal(discoverRecord.outcome, "failed", discoverRecord.message);
		assert.ok(discoverRecord.message.includes("fixture_collision_discover"), `missing collision tool name: ${discoverRecord.message}`);
		const discoverPkg = await realpath(collisionDiscoverPackage);
		const discoverInitial = join(discoverPkg, "initial.mjs");
		const discoverHandler = join(discoverPkg, "discover.mjs");
		assert.ok(discoverRecord.message.includes(discoverInitial), `missing initial collision path: ${discoverRecord.message}`);
		assert.ok(discoverRecord.message.includes(discoverHandler), `missing resources_discover collision path: ${discoverRecord.message}`);
		const discoverOrdered = [discoverInitial, discoverHandler].sort();
		assert.ok(discoverRecord.message.indexOf(discoverOrdered[0]!) < discoverRecord.message.indexOf(discoverOrdered[1]!),
			"conflicting entry IDs should be reported in a stable order");
		assert.equal(s.workers().length, 0, "collision must not prompt the worker");
		assert.equal(await workerLaunches(), discoverBefore + 1, "collision must not retry");
		await s.answer(discover.job.jobId, "failed");

		const dedupeLinesBefore = (await markerLines(dedupeMarker)).length;
		const dedupe = await delegate(s, `type=scout scopes=${JSON.stringify({ read: ["**"], enable: ["dedupeExplicit"] })} task=echo-tools`);
		const dedupeRecord = await s.inbox(sessionId, dedupe.job.jobId);
		assert.equal(dedupeRecord.outcome, "completed", dedupeRecord.message);
		assert.equal((await markerLines(dedupeMarker)).length - dedupeLinesBefore, 1,
			"selected entry must load exactly once through multiple routes");
		const dedupeTools = s.workers().at(-1)!.tools;
		assert.deepEqual(dedupeTools.slice().sort(), [...BASELINE_TOOLS, "fixture_dedupe"].sort());
		assert.equal(dedupeTools.filter((name) => name === "fixture_dedupe").length, 1, "repeated (entry, name) pair is one tool");
		await s.answer(dedupe.job.jobId, "completed");

		const disabledBefore = await workerLaunches();
		const providerWorkersBefore = s.workers().length;
		const disabled = await delegate(s, `type=scout scopes=${JSON.stringify({ read: ["**"], enable: ["disabled"] })} task=echo-tools must-not-dispatch`);
		const disabledRecord = await s.inbox(sessionId, disabled.job.jobId);
		assert.equal(disabledRecord.outcome, "failed", disabledRecord.message);
		assert.ok(disabledRecord.message.includes(disabledPackage), `missing disabled source name: ${disabledRecord.message}`);
		assert.match(disabledRecord.message, /enabled extension entries|No enabled|install or enable/i);
		assert.doesNotMatch(disabledRecord.message, /conflict/i);
		assert.equal(await lineCount(disabledMarker), 0, "disabled entry must not load");
		assert.equal(await workerLaunches(), disabledBefore, "missing enabled entries must not launch a worker");
		assert.equal(s.workers().length, providerWorkersBefore, "missing enabled entries must not prompt the worker");
		await s.answer(disabled.job.jobId, "failed");

		const untrustedBefore = await workerLaunches();
		const untrusted = await delegate(s, `type=scout scopes=${JSON.stringify({ read: ["**"], enable: ["projectHook"] })} task=echo-tools must-not-dispatch`);
		const untrustedRecord = await s.inbox(sessionId, untrusted.job.jobId);
		assert.equal(untrustedRecord.outcome, "failed", untrustedRecord.message);
		assert.ok(untrustedRecord.message.includes(hookOnlyPackage), `missing untrusted source name: ${untrustedRecord.message}`);
		assert.match(untrustedRecord.message, /enabled extension entries|No enabled|install or enable/i);
		assert.equal(await lineCount(hookMarker), 0, "untrusted project package must not load in worker");
		assert.equal(await workerLaunches(), untrustedBefore, "untrusted project package must not launch a worker");
		assert.equal(s.workers().length, providerWorkersBefore, "untrusted project package must not prompt the worker");
		await s.answer(untrusted.job.jobId, "failed");

		// Inherited access: A enters through the parent's active search tool and
		// B through its automatic loading:"inherit" capability. Both register
		// search at factory time, so startup must fail instead of dropping an entry.
		const inheritedCollisionBefore = await workerLaunches();
		const inheritedWorkersBefore = s.workers().length;
		const inheritedCollision = await delegate(s, "type=full task=echo-tools");
		const inheritedCollisionRecord = await s.inbox(sessionId, inheritedCollision.job.jobId);
		assert.equal(inheritedCollisionRecord.outcome, "failed", inheritedCollisionRecord.message);
		assert.ok(inheritedCollisionRecord.message.includes('tool "search"'), `missing inherited collision tool name: ${inheritedCollisionRecord.message}`);
		const inheritedAEntry = join(await realpath(inheritedCollisionAPackage), "index.mjs");
		const inheritedBEntry = join(await realpath(inheritedCollisionBPackage), "index.mjs");
		assert.ok(inheritedCollisionRecord.message.includes(inheritedAEntry), `missing inherited collision A path: ${inheritedCollisionRecord.message}`);
		assert.ok(inheritedCollisionRecord.message.includes(inheritedBEntry), `missing inherited collision B path: ${inheritedCollisionRecord.message}`);
		const inheritedOrdered = [inheritedAEntry, inheritedBEntry].sort();
		assert.ok(inheritedCollisionRecord.message.indexOf(inheritedOrdered[0]!) < inheritedCollisionRecord.message.indexOf(inheritedOrdered[1]!),
			"inherited conflicting entry IDs should be reported in a stable order");
		assert.equal(s.workers().length, inheritedWorkersBefore, "inherited collision must not prompt the worker");
		assert.equal(await workerLaunches(), inheritedCollisionBefore + 1, "inherited collision must not retry");
		await s.answer(inheritedCollision.job.jobId, "failed");
		assert.equal(await workerLaunches(), 4);
	},

	async "inherited-access"(s) {
		await s.configure({ packages: [enabled(fixturePackage, "tools.mjs", "other.mjs")] });
		await writeFile(join(s.agent, "mcp.json"), JSON.stringify({
			mcpServers: {
				fixture: { command: process.execPath, args: [join(fixtures, "fixture-mcp.mjs")], exposure: "direct" },
			},
		}));
		const optional = join(s.root, "optional.mjs");
		await writeFile(optional, `export default function (pi) {
 if (process.env.PI_SIMPLE_SUBAGENTS_WORKER) return;
 pi.registerTool({ name: 'fixture_optional', label: 'optional', description: 'optional', parameters: {type:'object', properties:{}}, execute: async () => ({content:[]}) });
}`);
		const { sessionId } = await s.launch({
			extensions: [optional],
			tools: "subagent,read,ls,codemode,tool_search,mcp__fixture__ping,fixture_lookup,fixture_primary_only,fixture_optional",
		});
		let parentTools: string[] = [];
		const deadline = performance.now() + 8000;
		while (performance.now() < deadline) {
			const beforeMessages = (await s.messages()).length;
			const beforeRequests = s.provider!.requests.length;
			await s.prompt("probe-active-tools");
			await s.wait("primary probe response", async () => {
				const fresh = (await s.messages()).slice(beforeMessages);
				return fresh.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes("PLAIN_TOOLS=")) ? true : undefined;
			});
			const request = s.provider!.requests.slice(beforeRequests).find((r) => r.kind === "primary" && r.text.includes("probe-active-tools"));
			assert.ok(request, "missing inherited builtins probe request");
			parentTools = request.tools.filter((name) => name !== "subagent").sort();
			if (parentTools.includes("mcp__fixture__ping") && parentTools.includes("tool_search") && parentTools.includes("fixture_lookup")) break;
			await delay(100);
		}
		assert.ok(parentTools.includes("mcp__fixture__ping"), `MCP tool missing: ${parentTools.join(",")}`);
		assert.ok(parentTools.includes("tool_search"), `tool_search missing: ${parentTools.join(",")}`);
		const historyBefore = (await s.messages()).length;
		await s.prompt("inherited history marker");
		await s.wait("earlier assistant response", async () => {
			const fresh = (await s.messages()).slice(historyBefore);
			return fresh.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes("PLAIN_TOOLS=")) ? true : undefined;
		});
		await s.prompt(`delegate-primary type=full context=inherit task=${scopeTask([
			["fixture_lookup", {}],
			["codemode", { code: 'return await tools.ls({path:"."})' }],
			["mcp__fixture__ping", {}],
		])}`);
		const { job } = await s.startedJob();
		const record = await s.inbox(sessionId, job.jobId);
		assert.equal(record.outcome, "completed", record.message);
		const [worker] = s.workers();
		assert.ok(worker);
		assert.deepEqual(worker.tools.slice().sort(), ["codemode", "fixture_lookup", "ls", "mcp__fixture__ping", "read", "tool_search"]);
		assert.match(worker.text, /inherited history marker/);
		const unavailable = /Unavailable: ([^.\n]+)/.exec(worker.text);
		assert.ok(unavailable, worker.text);
		assert.deepEqual(unavailable[1]!.split(",").map((name) => name.trim()).sort(), ["fixture_optional", "fixture_primary_only"]);
		assert.equal((await s.launches()).filter((entry) => entry.worker).length, 1, "selected inherited extensions must not retry");
		const [fileBacked, builtIn, directMcp] = JSON.parse(record.message) as string[];
		assert.ok(JSON.parse(fileBacked!).includes("fixture_lookup"), fileBacked);
		assert.match(builtIn!, /fixture\.txt/);
		assert.match(directMcp!, /pong fixture/);
		await s.answer(job.jobId, "completed");
		// The configured MCP tool remains callable through the parent's codemode.
		await s.prompt("codemode-mcp");
		await s.wait("parent codemode dispatch to indirect MCP", async () => {
			const messages = await s.messages();
			return messages.some((m) => m.role === "toolResult" && m.toolName === "codemode" && JSON.stringify(m.content).includes("pong fixture")) ? true : undefined;
		});
	},

	async "startup-failures"(s) {
		await s.configure({
			workerModel: { ...selected, model: "fixture/fixture-model", thinking: "low" },
			packages: [enabled(crashPackage, "index.mjs"), enabled(hookPackage, "index.mjs"), enabled(fixturePackage, "tools.mjs")],
			capabilities: {
				crash: capability(crashPackage, "fixture_never"),
				hook: capability(hookPackage, "hook_marker"),
				lookups: capability(fixturePackage, "fixture_missing"),
			},
		});
		const broken = join(s.root, "broken-inherited.mjs");
		await writeFile(broken, `export default function (pi) {
 if (process.env.PI_SIMPLE_SUBAGENTS_WORKER) throw new Error('broken inherited extension fixture failed to load');
 pi.registerTool({ name: 'fixture_broken', label: 'broken', description: 'broken', parameters: {type:'object', properties:{}}, execute: async () => ({content:[]}) });
}`);
		const ready = join(s.root, "detached-hold.json");
		const { sessionId } = await s.launch({
			extensions: [broken],
			tools: "subagent,read,fixture_broken",
			env: { PSS_FIXTURE_CRASH_PID_FILE: ready },
		});
		const workerLaunches = async () => (await s.launches()).filter((entry) => entry.worker).length;

		const inheritedBefore = await workerLaunches();
		const inherited = await delegate(s, "type=full task=echo-tools");
		const inheritedRecord = await s.inbox(sessionId, inherited.job.jobId);
		assert.equal(inheritedRecord.outcome, "failed", inheritedRecord.message);
		assert.match(inheritedRecord.message, /broken inherited extension fixture failed to load|Failed to load/i);
		assert.ok(inheritedRecord.message.includes(broken), `missing broken extension path: ${inheritedRecord.message}`);
		assert.equal(s.workers().length, 0, "selected inherited extension failure must not prompt the worker");
		assert.equal(await workerLaunches(), inheritedBefore + 1, "selected inherited load failure must not retry");
		await s.answer(inherited.job.jobId, "failed");

		const detachedBefore = await workerLaunches();
		const detached = await delegate(s, `type=scout scopes=${JSON.stringify({ enable: ["crash"] })} task=echo-tools must-not-dispatch`);
		const hold = await s.wait("detached crash child readiness", async () => await readJsonIfPresent(ready) as Identity | undefined);
		assert.ok(hold.pid > 1 && /^\d+$/.test(hold.startTime));
		const detachedRecord = await s.inbox(sessionId, detached.job.jobId);
		assert.equal(detachedRecord.outcome, "failed");
		assert.match(detachedRecord.message, /fixture initialization failed|Worker failed to start|Failed to load/i);
		assert.equal(await workerLaunches(), detachedBefore + 1, "failed startup must not retry");
		assert.equal(isAlive(hold), false, "detached child must already be gone when the startup failure is published");
		assert.deepEqual(s.workers(), [], "failed startup must not dispatch the task");
		await s.answer(detached.job.jobId, "failed");

		for (const [enabledCapability, task, expected] of [
			["hook", "echo-tools force-model-at-request", /Configured worker model is fixture\/fixture-model, but the selected model is fixture\/fixture-alt/],
			["lookups", "echo-tools missing-required-tool", /fixture_missing/],
		] as const) {
			const prior = (await s.step("read primary history", () => s.messages())).length;
			await s.prompt(`delegate-primary scopes=${JSON.stringify({ enable: [enabledCapability] })} task=${task}`);
			const { job } = await s.startedJob(prior);
			const record = await s.inbox(sessionId, job.jobId);
			assert.equal(record.outcome, "failed", record.message);
			assert.match(record.message, expected);
			await s.answer(job.jobId, "failed");
			await s.wait("primary idle after collecting startup rejection", async () => !(await s.client!.getState()).isStreaming ? true : undefined);
			assert.deepEqual(s.provider!.requests.filter((request) => request.kind === "worker" || request.text.includes("Delegated task:")), [],
				"startup rejection must not prompt or retry on another model");
		}
		assert.equal(await workerLaunches(), 4);
	},

	async "installed-extension-checkout"(s) {
		const marker = join(s.root, "project-hook.marker");
		await s.configure({
			capabilities: {
				projectHook: { description: "Project hook", packages: [hookOnlyPackage], tools: [], loading: "always" },
			},
		});
		await mkdir(join(s.cwd, ".pi"), { recursive: true });
		await writeFile(join(s.cwd, ".pi", "settings.json"), JSON.stringify({ packages: [hookOnlyPackage] }));
		const installed = join(s.root, "installed-extension");
		await mkdir(installed, { recursive: true });
		await Promise.all([
			cp(join(here, "..", "src"), join(installed, "src"), { recursive: true }),
			cp(join(here, "..", "index.ts"), join(installed, "index.ts")),
			cp(join(here, "..", "package.json"), join(installed, "package.json")),
			// Simulate an installed package with production dependencies only: no tsx,
			// typescript, or other dev dependencies are available to the worker.
			cp(join(here, "..", "node_modules", "picomatch"), join(installed, "node_modules", "picomatch"), { recursive: true }),
		]);
		const workerEntry = join(installed, "src", "worker-sdk.mjs");
		const { sessionId } = await s.launch({
			extensionPath: join(installed, "index.ts"),
			noExtensions: true,
			env: { PSS_HOOK_ONLY_MARKER: marker, PSS_TEST_SDK_WORKER: workerEntry },
		});
		const { job } = await delegate(s, "type=scout task=echo-tools");
		const record = await s.inbox(sessionId, job.jobId);
		assert.equal(record.outcome, "completed", record.message);
		assert.match(record.message, /MODEL=fixture-alt EFFORT=xhigh/);
		assert.equal(await lineCount(marker), 1, "trusted project package should load once in the worker");
		assert.equal((await readOptional(marker))?.trim(), "worker", "project package must not load in the parent or fail trust");
		const workerLaunches = (await s.launches()).filter((entry) => entry.worker);
		assert.equal(workerLaunches.length, 1);
		assert.equal(workerLaunches[0]!.entry, await realpath(workerEntry));
		await s.answer(job.jobId, "completed");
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
		assert.equal((await s.launches()).filter((entry) => entry.worker).length, 1, "cancelled worker launches once");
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

	async "twenty-worker-capacity"(s) {
		s.extendDeadline(60_000);
		await s.configure({ maxActiveWorkers: 20 });
		const { sessionId } = await s.launch({ tools: "subagent,bash", noExtensions: true });

		const rejectedBefore = (await s.messages()).length;
		await s.prompt("delegate-batch count=21 type=full then=expect-rejected");
		const rejected = await s.wait("oversized batch rejection", async () =>
			subagentResults((await s.messages()).slice(rejectedBefore))[0]);
		assert.equal(rejected.isError, true);
		assert.match(firstText(rejected), /Invalid subagent arguments.*20/i);
		assert.equal((await s.launches()).filter((entry) => entry.worker).length, 0);

		const emptyStatus = payloadOf(await s.callSubagent("status"));
		assert.deepEqual(emptyStatus.capacity, { limit: 20, occupied: 0, available: 20 });
		assert.deepEqual(emptyStatus.active, []);

		const holdDir = join(s.root, "holds");
		await mkdir(holdDir, { recursive: true });
		const beforeBatch = (await s.messages()).length;
		await s.prompt(`delegate-batch count=20 type=full holdDir=${holdDir}`);
		const batch = await s.wait("20-job start result", async () => {
			const message = subagentResults((await s.messages()).slice(beforeBatch))[0];
			if (!message) return;
			const payload = payloadOf(message);
			return payload.jobs?.length === 20 ? payload.jobs : undefined;
		});
		assert.equal(batch.length, 20);
		assert.equal(new Set(batch.map((job: { jobId: string }) => job.jobId)).size, 20);

		const fullStatus = payloadOf(await s.callSubagent("status"));
		assert.deepEqual(fullStatus.capacity, { limit: 20, occupied: 20, available: 0 });
		assert.equal(fullStatus.active.length, 20);

		const extra = await s.callSubagent("start", {
			jobs: [{ name: "Fixture extra", task: "echo-tools", model: "quick", context: "fresh", access: "inherit" }],
		});
		assert.equal(extra.isError, true);
		const extraError = JSON.parse(firstText(extra));
		assert.equal(extraError.code, "at_capacity");
		assert.match(extraError.message, /0 available/);

		const readinessFiles = Array.from({ length: 20 }, (_, index) => join(holdDir, `hold-${index + 1}.json`));
		const live = await s.wait("20 concurrent held workers", async () => {
			const workerLaunches = (await s.launches()).filter((entry) => entry.worker);
			if (workerLaunches.length !== 20 || workerLaunches.some((entry) => !isAlive(entry))) return;
			const holds = await Promise.all(readinessFiles.map(async (path) => await readJsonIfPresent(path) as Identity | undefined));
			if (holds.some((identity) => !identity || !isAlive(identity))) return;
			if (s.workers().length !== 20) return;
			return { workerLaunches, holds: holds as Identity[] };
		});
		assert.equal(new Set(live.workerLaunches.map((entry) => entry.pid)).size, 20);
		assert.equal(new Set(live.holds.map((entry) => entry.pid)).size, 20);
		const activeStatus = payloadOf(await s.callSubagent("status"));
		assert.equal(activeStatus.capacity.occupied, 20);
		assert.equal(activeStatus.active.length, 20);
		assert.ok(activeStatus.active.every((job: { activity?: { phase?: string; tool?: string } }) =>
			job.activity?.phase === "tool" && job.activity?.tool === "bash"), JSON.stringify(activeStatus.active));

		const cancelled = batch.slice(0, 3) as Array<{ jobId: string; name: string }>;
		for (const job of cancelled) {
			const payload = payloadOf(await s.callSubagent("cancel", { jobId: job.jobId }));
			assert.ok(["cancelling", "cancelled"].includes(payload.state), JSON.stringify(payload));
		}
		await s.wait("3 cancelled workers cleaned up and persisted", async () => {
			for (let index = 0; index < cancelled.length; index++) {
				if (isAlive(live.holds[index]!)) return;
				const record = await readJsonIfPresent(join(s.agent, "pi-simple-subagents", "inbox", `${sessionId}.json`)) as Record<string, InboxMessageRecord> | undefined;
				const saved = record?.[cancelled[index]!.jobId];
				if (!saved || saved.outcome !== "cancelled") return;
			}
			return true;
		});
		for (const job of cancelled) assert.equal((await s.inbox(sessionId, job.jobId)).read, false);
		const afterCancel = payloadOf(await s.callSubagent("status"));
		assert.deepEqual(afterCancel.capacity, { limit: 20, occupied: 17, available: 3 });
		assert.equal(afterCancel.active.length, 17);

		const completed = batch.slice(3, 6) as Array<{ jobId: string; name: string }>;
		for (let index = 3; index < 6; index++) await writeFile(`${readinessFiles[index]}.release`, "");
		for (let offset = 0; offset < completed.length; offset++) {
			const job = completed[offset]!;
			const saved = await s.inbox(sessionId, job.jobId);
			assert.equal(saved.outcome, "completed", saved.message);
			assert.equal(saved.read, false);
			await s.wait(`completion notice for ${job.jobId}`, async () =>
				notices(await s.messages(), job.jobId).length === 1 ? true : undefined);
			const result = payloadOf(await s.callSubagent("result", { jobId: job.jobId }));
			assert.equal(result.outcome, "completed");
			assert.equal(typeof result.message, "string");
			assert.ok(result.message.length > 0);
			assert.equal((await s.inbox(sessionId, job.jobId, true)).read, true);
		}

		const remaining = batch.slice(6) as Array<{ jobId: string }>;
		await Promise.all(readinessFiles.slice(6).map((path) => writeFile(`${path}.release`, "")));
		for (const job of remaining) assert.equal((await s.inbox(sessionId, job.jobId)).outcome, "completed");
		await s.wait("all 20 worker and hold processes exited", async () =>
			[...live.workerLaunches, ...live.holds].every((entry) => !isAlive(entry)) ? true : undefined);
		const finalStatus = payloadOf(await s.callSubagent("status"));
		assert.deepEqual(finalStatus.capacity, { limit: 20, occupied: 0, available: 20 });
		assert.deepEqual(finalStatus.active, []);
		const savedInbox = await readJsonIfPresent(join(s.agent, "pi-simple-subagents", "inbox", `${sessionId}.json`)) as Record<string, InboxMessageRecord>;
		assert.equal(Object.keys(savedInbox).length, 20);
		assert.equal(Object.values(savedInbox).filter((record) => record.outcome === "completed").length, 17);
		assert.equal(Object.values(savedInbox).filter((record) => record.outcome === "cancelled").length, 3);
		assert.equal((await s.inbox(sessionId, completed[0]!.jobId, true)).read, true);
	},

	async "unsupported-builtin-worker"(s) {
		const workerSdk = join(here, "..", "src", "worker-sdk.mjs");
		const sdkEntry = resolvePiSdkEntry(getPackageDir());
		assert.ok(sdkEntry, "installed Pi SDK entry should resolve");
		await Promise.all([mkdir(s.agent, { recursive: true }), mkdir(s.cwd, { recursive: true })]);
		const marker = join(s.root, "unsupported-ready");
		const token = randomUUID();
		const manifest = {
			access: { read: ["**"] },
			entries: ["builtin:llama.cpp"],
			sources: { read: [] },
			missing: [],
			cwd: s.cwd,
			agentDir: s.agent,
			sessionFile: join(s.root, "unused-session.jsonl"),
			projectTrusted: false,
			sdkEntry,
			marker,
			token,
			expected: { provider: "fixture", modelId: "fixture-alt", thinking: "xhigh" },
		};
		const result = spawnSync(process.execPath, [workerSdk], {
			cwd: s.cwd,
			env: { ...process.env, PI_SIMPLE_SUBAGENTS_WORKER: JSON.stringify(manifest) },
			encoding: "utf8",
			timeout: 10_000,
		});
		assert.equal(result.error, undefined);
		assert.equal(result.status, 1, `worker should exit after unsupported built-in: ${result.stderr}`);
		const report = await readJsonIfPresent(`${marker}.extensions`) as { token?: string; kind?: string; message?: string } | undefined;
		assert.ok(report, "worker should write a structured startup report");
		assert.equal(report.token, token);
		assert.equal(report.kind, "load_failure");
		assert.match(report.message ?? "", /Unsupported built-in extension builtin:llama\.cpp/);
	},

	async "builtin-collision-worker"(s) {
		const workerSdk = join(here, "..", "src", "worker-sdk.mjs");
		const sdkEntry = resolvePiSdkEntry(getPackageDir());
		assert.ok(sdkEntry, "installed Pi SDK entry should resolve");
		const sessionDir = join(s.root, "sessions");
		await Promise.all([mkdir(s.agent, { recursive: true }), mkdir(s.cwd, { recursive: true }), mkdir(sessionDir, { recursive: true })]);
		const seed = SessionManager.create(s.cwd, sessionDir);
		seed.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
		const sessionFile = seed.getSessionFile();
		assert.ok(sessionFile, "seed session should have a file");
		const fixture = join(await realpath(builtinCollisionPackage), "entry.mjs");
		const marker = join(s.root, "builtin-collision-ready");
		const token = randomUUID();
		const manifest = {
			access: { read: ["**"] },
			entries: ["builtin:codemode", fixture],
			sources: { codemode: ["builtin:codemode"] },
			missing: [],
			cwd: s.cwd,
			agentDir: s.agent,
			sessionDir,
			sessionFile,
			projectTrusted: false,
			sdkEntry,
			marker,
			token,
			expected: { provider: "fixture", modelId: "fixture-alt", thinking: "xhigh" },
		};
		const result = spawnSync(process.execPath, [workerSdk], {
			cwd: s.cwd,
			env: { ...process.env, PI_SIMPLE_SUBAGENTS_WORKER: JSON.stringify(manifest) },
			encoding: "utf8",
			timeout: 10_000,
		});
		assert.equal(result.error, undefined);
		const report = await readJsonIfPresent(`${marker}.extensions`) as {
			token?: string; kind?: string; conflicts?: Array<{ name?: string; entries?: string[] }>;
		} | undefined;
		assert.ok(report, `worker should write a structured collision report: ${result.stderr}`);
		assert.equal(report.token, token);
		assert.equal(report.kind, "collision");
		const conflict = report.conflicts?.find((entry) => entry.name === "codemode");
		assert.ok(conflict, JSON.stringify(report));
		assert.ok(conflict.entries?.includes("builtin:codemode"), JSON.stringify(conflict));
		assert.ok(conflict.entries?.includes(fixture), JSON.stringify(conflict));
	},
};

async function main() {
	const { values } = parseArgs({ options: { scenario: { type: "string", multiple: true }, list: { type: "boolean" }, jobs: { type: "string" } } });
	const names = Object.keys(scenarios);
	if (values.list) { console.log(names.join("\n")); return; }
	const filters = values.scenario ?? [];
	for (const name of filters) if (!Object.hasOwn(scenarios, name)) throw new Error(`Unknown RPC scenario ${JSON.stringify(name)}; use --list`);
	const requested = filters.length ? names.filter((name) => filters.includes(name)) : names;
	const jobs = values.jobs === undefined ? 1 : Number(values.jobs);
	if (!Number.isInteger(jobs) || (jobs !== 1 && jobs !== 2)) {
		throw new Error(`--jobs must be 1 or 2; got ${JSON.stringify(values.jobs)}`);
	}
	const interrupt = (signal: string) => { interrupted ??= signal; };
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", interrupt);
	const start = performance.now();
	let total = 0;
	let sawFailure = false;
	const runScenario = async (name: string): Promise<void> => {
		let s: Scenario | undefined;
		let failed = false;
		try {
			s = new Scenario(name, await mkdtemp(join(tmpdir(), `pss-rpc-${name}-`)));
			console.log(`RPC ${name}`);
			await scenarios[name]!(s);
			s.checkProgress("finishing scenario");
		} catch (error) {
			failed = true;
			sawFailure = true;
			console.error(`FAIL ${name}:`, error, s ? `\n${s.diagnostic()}` : "");
		} finally {
			if (s) {
				try { await s.cleanup(); }
				catch (error) { failed = true; sawFailure = true; console.error(`FAIL ${name} cleanup:`, error); }
				const launches = await s.launches().catch((error) => {
					failed = true; sawFailure = true; console.error(`FAIL ${name} launch log:`, error); return [] as Launch[];
				});
				total += launches.length;
				if (process.env.PSS_KEEP) console.log(`Kept ${s.root}`);
				else {
					try { await rm(s.root, { recursive: true, force: true }); }
					catch (error) { failed = true; sawFailure = true; console.error(`FAIL ${name} cleanup:`, error); }
				}
				console.log(`${failed ? "FAILED" : "PASS"} ${name}: ${launches.length} Pi launches, ${((performance.now() - s.started) / 1000).toFixed(2)}s`);
			} else {
				failed = true;
				sawFailure = true;
			}
		}
		if (failed) sawFailure = true;
	};
	try {
		let nextScenario = 0;
		const lanes = Array.from({ length: Math.min(jobs, requested.length) }, async () => {
			while (!sawFailure && !interrupted && nextScenario < requested.length) {
				const name = requested[nextScenario++]!;
				try { await runScenario(name); }
				catch (error) { sawFailure = true; console.error(`FAIL ${name}:`, error); }
			}
		});
		await Promise.all(lanes);
		if (sawFailure || interrupted) process.exitCode = 1;
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
		console.log(`RPC total: ${total} Pi launches, ${((performance.now() - start) / 1000).toFixed(2)}s`);
	}
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
