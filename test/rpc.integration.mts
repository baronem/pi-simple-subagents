/**
 * Isolated RPC integration checks against the installed Pi CLI.
 *
 * Uses a deterministic loopback fixture provider, a fixture MCP server, and
 * disposable HOME / agent / session / checkout directories. Never touches a
 * live Pi profile. Run: npm run test:rpc  (prints PASS/FAIL per check,
 * exits non-zero on any failure; set PSS_KEEP=1 to keep temp dirs).
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { RpcClient, SessionManager, getPackageDir } from "@earendil-works/pi-coding-agent";
import { startFixtureProvider, type FixtureProvider } from "./fixtures/fixture-provider.mts";
import { createWorkerFork, type ForkDeps } from "../src/forks.ts";
import { InboxStore } from "../src/inbox.ts";
import { Supervisor, type SupervisorDeps } from "../src/supervisor.ts";
import { BASELINE_TOOLS, type Access } from "../src/types.ts";
import { resolveLoadout, type ToolSource } from "../src/worker-loadout.ts";
import type { Capability } from "../src/settings.ts";
import { RpcWorkerAdapter, resolvePiCliPath, type WorkerHandle } from "../src/worker.ts";
import { isAlive, isRunning, listDescendants, signalPid, waitForPidsGone } from "../src/process-tree.ts";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const extensionPath = join(repoRoot, "index.ts");
const mcpFixturePath = join(here, "fixtures", "fixture-mcp.mjs");
const cliPath = resolvePiCliPath(getPackageDir(), process.argv[1]);
assert.ok(cliPath, "could not resolve Pi CLI path");

let checks = 0;
let failures = 0;
function check(name: string, condition: unknown, detail = ""): void {
	checks++;
	if (condition) {
		console.log(`ok - ${name}`);
	} else {
		failures++;
		console.log(`FAIL - ${name}${detail ? ` :: ${detail}` : ""}`);
	}
}

async function scenario(name: string, fn: () => Promise<void>): Promise<void> {
	try {
		await fn();
	} catch (error) {
		check(`${name} (threw)`, false, error instanceof Error ? (error.stack ?? error.message) : String(error));
	}
}

async function waitFor(label: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 45000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (await predicate()) return;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
}

interface Env {
	root: string;
	home: string;
	agentDir: string;
	sessionDir: string;
	cwd: string;
}

const fixturePackage = join(here, "fixtures", "fixture-package");
const hookPackage = join(here, "fixtures", "hook-package");
const crashPackage = join(here, "fixtures", "crash-package");
const absentSource = "git:https://127.0.0.1:1/missing-fixture";
const lookups: Capability = { description: "Fixture lookups", packages: [fixturePackage], tools: ["fixture_lookup"] };
const other: Capability = { description: "Other fixture lookup", packages: [fixturePackage], tools: ["fixture_other"] };
const shared: Capability = { ...lookups, description: "Second capability sharing the lookup entry and tool" };
const deferred: Capability = { description: "Deferred fixture", packages: [fixturePackage], tools: ["fixture_unselected"] };
const missingTool: Capability = { description: "Missing fixture", packages: [fixturePackage], tools: ["fixture_missing"] };
const selected = { provider: "fixture", id: "fixture-model", thinking: "low", description: "Fixture model" } as const;
const defaultSettings = { models: { quick: { model: "fixture/fixture-model", thinking: "low", description: "Fixture model" } }, capabilities: { lookups, other } };
const inherited = [
 ...["read","grep","find","ls","bash"].map((name) => ({name, path: `builtin:${name}`, source: "builtin"})),
 {name:"codemode",path:"builtin:codemode",source:"builtin"},
 {name:"mcp__fixture__ping",path:"builtin:mcp",source:"builtin"},
] satisfies ToolSource[];
async function makeEnv(root: string, name: string, provider: FixtureProvider, withFixturePackage: boolean): Promise<Env> {
	const base = join(root, name);
	const env: Env = {
		root: base,
		home: join(base, "home"),
		agentDir: join(base, "agent"),
		sessionDir: join(base, "sessions"),
		cwd: join(base, "checkout"),
	};
	await mkdir(env.home, { recursive: true });
	await mkdir(join(env.agentDir, "pi-simple-subagents"), { recursive: true });
	await mkdir(join(env.cwd, ".agents", "skills", "fixture-skill"), { recursive: true });
	await mkdir(env.sessionDir, { recursive: true });
	await writeFile(join(env.cwd, "fixture.txt"), "alpha fixture\n", "utf8");
	await writeFile(join(env.cwd, "AGENTS.md"), "# Fixture project\n\nAGENTSMARKER: follow fixture instructions.\n", "utf8");
	await writeFile(
		join(env.cwd, ".agents", "skills", "fixture-skill", "SKILL.md"),
		"---\nname: fixture-skill\ndescription: Fixture skill for integration tests. Use when asked about fixture skills.\n---\n\n# Fixture skill\n",
		"utf8",
	);
	const model = (id: string) => ({
		id,
		name: id,
		reasoning: true,
		thinkingLevelMap: { xhigh: "xhigh", max: "max" },
		contextWindow: 128000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	await writeFile(
		join(env.agentDir, "models.json"),
		JSON.stringify({
			providers: {
				fixture: {
					baseUrl: `http://127.0.0.1:${provider.port}/v1`,
					apiKey: "fixture-key",
					api: "openai-completions",
					models: [model("fixture-model"), model("fixture-alt")],
				},
			},
		}),
		"utf8",
	);
	await writeFile(
		join(env.agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: "fixture",
			defaultModelId: "fixture-model",
			defaultThinkingLevel: "high",
			modelThinkingLevels: { "fixture/fixture-alt": "low" },
			packages: withFixturePackage ? [{ source: fixturePackage, extensions: ["tools.mjs", "other.mjs"] }, absentSource] : [],
		}),
		"utf8",
	);
	await writeFile(
		join(env.agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: { fixture: { command: "node", args: [mcpFixturePath], exposure: "direct" } },
		}),
		"utf8",
	);
	await writeSubagentSettings(env, defaultSettings);
	return env;
}

async function writeSubagentSettings(env: Env, settings: unknown): Promise<void> {
	const path = join(env.agentDir, "pi-simple-subagents", "settings.json");
	await writeFile(path, JSON.stringify(settings ?? defaultSettings), "utf8");
}

async function setPackages(env: Env, packages: unknown[]): Promise<void> {
	const path = join(env.agentDir, "settings.json");
	const settings = await readJson(path);
	settings.packages = packages;
	await writeFile(path, JSON.stringify(settings), "utf8");
}

function inboxPath(env: Env, sessionId: string): string {
	return join(env.agentDir, "pi-simple-subagents", "inbox", `${sessionId}.json`);
}

async function readJson(path: string): Promise<any> {
	return JSON.parse(await readFile(path, "utf8"));
}

async function findSleep45(): Promise<number[]> {
	try {
		const { stdout } = await execFileAsync("ps", ["-eo", "pid=,args="]);
		return stdout
			.split("\n")
			.filter((line) => line.includes("sleep 45"))
			.map((line) => Number(line.trim().split(/\s+/)[0]))
			.filter((pid) => Number.isInteger(pid));
	} catch {
		return [];
	}
}

const forkDeps: ForkDeps = {
	createManager: (cwd, sessionDir, options) => SessionManager.create(cwd, sessionDir, options),
	openManager: (path, sessionDir) => SessionManager.open(path, sessionDir),
};

async function makeParentSession(env: Env, plantToolCall = false): Promise<{ file: string; branch: any[] }> {
	const manager = SessionManager.create(env.cwd, env.sessionDir);
	manager.appendMessage({ role: "user", content: "parent marker request", timestamp: Date.now() });
	if (plantToolCall) {
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "call-launch-planted", name: "subagent", arguments: { action: "start" } }],
			api: "openai-completions",
			provider: "fixture",
			model: "fixture-model",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse",
			timestamp: Date.now(),
		} as never);
	}
	return { file: manager.getSessionFile()!, branch: manager.getBranch() as any[] };
}

async function directWorker(
	env: Env,
	provider: FixtureProvider,
	options: {
		type: "scout" | "research" | "edit" | "full";
		task: string;
		context?: "fresh" | "inherit";
		providerId?: string;
		modelId?: string;
		thinking?: string;
		plantToolCall?: boolean;
		access?: Access;
		workerCli?: string;
		capabilities?: Capability[];
	},
): Promise<{ handle: WorkerHandle; outcome: any; requestsFrom: number }> {
	const parent = await makeParentSession(env, options.plantToolCall ?? false);
	const fork = createWorkerFork(forkDeps, {
		cwd: env.cwd,
		sessionDir: env.sessionDir,
		parentSessionFile: parent.file,
		name: "Direct",
		context: options.context ?? "fresh",
		toolCallId: "call-launch-planted",
		branch: parent.branch,
	});
	const access = options.access ?? (options.type === "full" ? "inherit" : { read: ["**"], ...(options.type === "edit" ? { write: ["**"] } : {}) });
	const capabilities = options.capabilities ?? (access !== "inherit" && access.enable ? access.enable.map((name) => ({ other, deferred, missingTool, lookups, shared })[name as "other" | "deferred" | "missingTool" | "lookups" | "shared"]!) : []);
	const loadout = await resolveLoadout(access, capabilities, { ...env, projectTrusted: true }, inherited);
	const adapter = new RpcWorkerAdapter({ cliPath: options.workerCli ?? cliPath, abortTimeoutMs: 150, settleGraceMs: 400, stopTimeoutMs: 800 });
	const requestsFrom = provider.requests.length;
	const handle = adapter.launch(
		{
			loadout,
			task: options.task,
			cwd: env.cwd,
			agentDir: env.agentDir,
			sessionDir: env.sessionDir,
			sessionFile: fork.sessionFile,
			projectTrusted: true,
			thinking: options.thinking ?? "low",
			provider: options.providerId ?? "fixture",
			modelId: options.modelId ?? "fixture-model",
		},
		{ onActivity: () => undefined },
	);
	const outcome = await new Promise<any>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("worker done timeout")), 60000);
		handle.done.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
	return { handle, outcome, requestsFrom };
}

function workerRequestsSince(provider: FixtureProvider, from: number) {
	return provider.requests.slice(from).filter((r) => !r.tools.includes("subagent"));
}

async function launchPrimary(
	env: Env,
	options: { sessionId?: string; thinking?: string; noSession?: boolean; providerId?: string; modelId?: string; extraArgs?: string[]; envExtra?: Record<string, string>; extension?: string } = {},
): Promise<{ client: RpcClient; sessionId: string; sessionFile: string }> {
	const client = new RpcClient({
		cliPath,
		cwd: env.cwd,
		provider: options.providerId ?? "fixture",
		model: options.modelId ?? "fixture-model",
		env: { HOME: env.home, ...(options.envExtra ?? {}) },
		args: [
			"--agent-dir",
			env.agentDir,
			"--session-dir",
			env.sessionDir,
			...(options.noSession ? ["--no-session"] : ["--session-id", options.sessionId ?? "primary"]),
			"--approve",
			"--offline",
			"--thinking",
			options.thinking ?? "minimal",
			...(options.extraArgs ?? []),
			"-e",
			options.extension ?? extensionPath,
		],
	});
	await client.start();
	let state: any;
	for (let i = 0; i < 20 && !state; i++) {
		try {
			state = await client.getState();
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
	}
	assert.ok(state, "primary getState failed");
	return { client, sessionId: state.sessionId, sessionFile: state.sessionFile ?? "" };
}

async function waitForInboxRecord(env: Env, sessionId: string, jobIdHint?: string): Promise<{ jobId: string; record: any }> {
	let found: { jobId: string; record: any } | undefined;
	await waitFor("inbox record", async () => {
		try {
			const data = await readJson(inboxPath(env, sessionId));
			const entries = Object.entries(data);
			const hit = jobIdHint ? entries.find(([id]) => id === jobIdHint) : entries[0];
			if (hit) {
				found = { jobId: hit[0], record: hit[1] };
				return true;
			}
		} catch {
			/* not yet */
		}
		return false;
	});
	return found!;
}

/** Writes an extension that registers extfixture/ext-model + ext-alt only in the primary. */
async function writeExtProviderExtension(env: Env, provider: FixtureProvider): Promise<string> {
	const dir = join(env.agentDir, "extensions");
	await mkdir(dir, { recursive: true });
	const baseUrl = `http://127.0.0.1:${provider.port}/v1`;
	const model = (id: string) =>
		`{ id: "${id}", name: "${id}", reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 16384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }`;
	const path = join(dir, "ext-provider.mts");
	await writeFile(
		path,
		[
			'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
			"export default function (pi: ExtensionAPI) {",
			`	pi.registerProvider("extfixture", { name: "extfixture", apiKey: "fixture-key", baseUrl: "${baseUrl}", api: "openai-completions", models: [${model("ext-model")}, ${model("ext-alt")}] });`,
			"}",
			"",
		].join("\n"),
		"utf8",
	);
	return path;
}

async function main(): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "pss-rpc-"));
	const provider = await startFixtureProvider();
	console.log(`temp root: ${root}`);
	console.log(`fixture provider: 127.0.0.1:${provider.port}`);
	const previousHome = process.env.HOME;
	try {
		const env = await makeEnv(root, "main", provider, true);
		process.env.HOME = env.home;

		// ---- Direct adapter checks ----
		await scenario("verified startup and exact capability loadout", async () => {
			const options = { type: "scout", task: "echo-tools", access: { enable: ["lookups", "other", "shared"] } } as const;
			const bin = join(env.root, "offline-bin");
			await mkdir(bin);
			const gitAttempts = join(env.root, "worker-git-attempts");
			const git = (await execFileAsync("which", ["git"])).stdout.trim();
			await writeFile(join(bin, "git"), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.some(arg => arg === 'clone' || arg === 'fetch' || arg === 'ls-remote')) {
 appendFileSync(${JSON.stringify(gitAttempts)}, args.join(' ') + '\\n');
 process.exit(1);
}
process.exit(spawnSync(${JSON.stringify(git)}, args, { stdio: 'inherit' }).status ?? 1);
`, { mode: 0o755 });
			const offlineShim = join(env.root, "offline-worker.mjs");
			await writeFile(offlineShim, `process.env.PATH = ${JSON.stringify(`${bin}:`)} + process.env.PATH;\nawait import(${JSON.stringify(cliPath)});\n`);
			const good = await directWorker(env, provider, { ...options, workerCli: offlineShim });
			check("worker does not install or refresh an absent configured remote package", !existsSync(gitAttempts));
			const expected = [...BASELINE_TOOLS, "fixture_lookup", "fixture_other"].sort().join(",");
			check("worker request selects only baseline and requested installed tools", workerRequestsSince(provider, good.requestsFrom)[0]?.tools.slice().sort().join(",") === expected, JSON.stringify(good.outcome));
			const request = await directWorker(env, provider, { ...options, task: 'scope-tools [["fixture_lookup",{}]]' });
			const registry = JSON.parse(JSON.parse(String(request.outcome.text))[0]);
			check("explicit registry excludes unselected deferred siblings", registry.join(",") === expected, JSON.stringify(registry));
			const shim = join(env.root, "broken-guard.mjs");
			await writeFile(shim, `process.env.PI_SIMPLE_SUBAGENTS_WORKER = 'null';\nawait import(${JSON.stringify(cliPath)});\n`);
			const bad = await directWorker(env, provider, { ...options, workerCli: shim });
			check("invalid readiness prevents dispatch", bad.outcome.kind === "failed" && workerRequestsSince(provider, bad.requestsFrom).length === 0, JSON.stringify(bad.outcome));
			await writeFile(shim, `process.argv[process.argv.indexOf('--thinking') + 1] = 'medium';\nawait import(${JSON.stringify(cliPath)});\n`);
			const mismatch = await directWorker(env, provider, { ...options, workerCli: shim });
			check("thinking mismatch prevents dispatch", mismatch.outcome.kind === "failed" && /Pi selected.*medium/.test(mismatch.outcome.message) && workerRequestsSince(provider, mismatch.requestsFrom).length === 0, JSON.stringify(mismatch.outcome));
		});
		await scenario("worker model selection is enforced against the registry and before requests", async () => {
			const unknownFrom = provider.requests.length;
			const unknown = await directWorker(env, provider, {
				type: "scout",
				task: "echo-tools",
				modelId: "fixture-unknown",
				thinking: "low",
			});
			check("known provider with unknown model ID fails before dispatch",
				unknown.outcome.kind === "failed" && /fixture-unknown/.test(unknown.outcome.message) && workerRequestsSince(provider, unknownFrom).length === 0,
				JSON.stringify(unknown.outcome));

			const hookEnv = await makeEnv(root, "model-hooks", provider, false);
			await setPackages(hookEnv, [{ source: hookPackage, extensions: ["index.mjs"] }]);
			const hookCapability = { description: "Model hook fixture", packages: [hookPackage], tools: ["hook_marker"] };

			const modelFrom = provider.requests.length;
			const modelChanged = await directWorker(hookEnv, provider, {
				type: "scout",
				access: { enable: ["hook"] },
				capabilities: [hookCapability],
				task: "echo-tools force-model",
			});
			check("before_agent_start model change fails before a provider request",
				modelChanged.outcome.kind === "failed" && /selected model/i.test(modelChanged.outcome.message) && modelChanged.outcome.message.includes("fixture-alt") && workerRequestsSince(provider, modelFrom).length === 0,
				JSON.stringify(modelChanged.outcome));

			const thinkingFrom = provider.requests.length;
			const thinkingChanged = await directWorker(hookEnv, provider, {
				type: "scout",
				access: { enable: ["hook"] },
				capabilities: [hookCapability],
				task: "echo-tools force-thinking",
			});
			check("before_agent_start thinking change fails before a provider request",
				thinkingChanged.outcome.kind === "failed" && /thinking level/i.test(thinkingChanged.outcome.message) && /high/.test(thinkingChanged.outcome.message) && workerRequestsSince(provider, thinkingFrom).length === 0,
				JSON.stringify(thinkingChanged.outcome));

			const requestFrom = provider.requests.length;
			const requestChanged = await directWorker(hookEnv, provider, {
				type: "scout",
				access: { enable: ["hook"] },
				capabilities: [hookCapability],
				task: "echo-tools force-model-at-request",
			});
			check("model change before a provider request fails without sending it",
				requestChanged.outcome.kind === "failed" && /selected model/i.test(requestChanged.outcome.message) && requestChanged.outcome.message.includes("fixture-alt") && workerRequestsSince(provider, requestFrom).length === 0,
				JSON.stringify(requestChanged.outcome));
		});

		await scenario("worker startup failure reaps detached extension process before slot release", async () => {
			const crashEnv = await makeEnv(root, "crash-init", provider, false);
			await setPackages(crashEnv, [{ source: crashPackage, extensions: ["index.mjs"] }]);
			const pidFile = join(crashEnv.root, "detached.pid");
			const previousPidEnv = process.env.PSS_FIXTURE_CRASH_PID_FILE;
			process.env.PSS_FIXTURE_CRASH_PID_FILE = pidFile;
			const parent = await makeParentSession(crashEnv);
			const inbox = new InboxStore(join(crashEnv.agentDir, "crash-inbox.json"));
			const adapter = new RpcWorkerAdapter({ cliPath, isolateProcess: true });
			const notices: Parameters<SupervisorDeps["sendNotice"]>[0][] = [];
			const warnings: string[] = [];
			const supervisor = new Supervisor({
				inbox,
				adapter: { launch: (spec, callbacks) => adapter.launch(spec, callbacks) },
				createFork: (request) => createWorkerFork(forkDeps, request),
				catalog: {
					models: new Map([["quick", selected]]),
					capabilities: new Map([["crash", { description: "Crash fixture", packages: [crashPackage], tools: ["fixture_never"] }]]),
					longRunningReminderMinutes: 0,
				},
				sendNotice: (notice) => notices.push(notice),
				onStatusChange: () => undefined,
				notifyWarning: (warning) => warnings.push(warning),
				cleanupConfirmTimeoutMs: 5000,
			});
			try {
				const from = provider.requests.length;
				const started = supervisor.start(
					[{ name: "Crash startup", model: "quick", access: { enable: ["crash"] }, context: "fresh", task: "echo-tools" }],
					{
						cwd: crashEnv.cwd,
						agentDir: crashEnv.agentDir,
						sessionDir: crashEnv.sessionDir,
						parentSessionFile: parent.file,
						branch: parent.branch,
						toolCallId: "crash-init",
						projectTrusted: true,
						inheritedTools: [],
					},
				);
				const { jobId } = started.jobs[0]!;
				await waitFor("detached crash fixture pid file", () => existsSync(pidFile), 10000);
				const detachedPid = Number((await readFile(pidFile, "utf8")).trim());
				check("crash fixture spawned a detached process", Number.isInteger(detachedPid) && detachedPid > 1, String(detachedPid));
				let releasedWhileRunning = false;
				await waitFor("crash startup job slot release", async () => {
					const status = await supervisor.status();
					if (status.capacity.occupied !== 0) return false;
					if (isRunning(detachedPid)) releasedWhileRunning = true;
					return true;
				}, 15000);
				await waitFor("crash startup completion notice", () => notices.length > 0, 5000);
				const result = await supervisor.result(jobId);
				check("startup failure is reported", result.outcome === "failed" && /fixture initialization failed|Worker failed to start|Failed to load/i.test(result.message), JSON.stringify(result));
				check("task was never sent to the provider", provider.requests.slice(from).length === 0, String(provider.requests.slice(from).length));
				check("detached process is gone before the slot is released", !releasedWhileRunning && !isRunning(detachedPid), JSON.stringify({ releasedWhileRunning, alive: isAlive(detachedPid), warnings }));
				if (isAlive(detachedPid)) signalPid(detachedPid, "SIGKILL");
			} finally {
				await supervisor.shutdown();
				if (previousPidEnv === undefined) delete process.env.PSS_FIXTURE_CRASH_PID_FILE;
				else process.env.PSS_FIXTURE_CRASH_PID_FILE = previousPidEnv;
			}
		});

		await scenario("selected deferred and late registration", async () => {
			const explicit = await directWorker(env, provider, { type: "scout", access: { enable: ["deferred", "other"] }, task: "echo-tools" });
			const tools = workerRequestsSince(provider, explicit.requestsFrom)[0]?.tools;
			check("selected deferred and resources_discover tools reach the provider", explicit.outcome.kind === "completed" && tools?.slice().sort().join(",") === [...BASELINE_TOOLS, "fixture_other", "fixture_unselected"].sort().join(","), JSON.stringify(explicit.outcome));
			const missing = await directWorker(env, provider, { type: "scout", access: { enable: ["missingTool"] }, task: "echo-tools" });
			check("genuinely missing tool fails before dispatch", missing.outcome.kind === "failed" && /fixture_missing/.test(missing.outcome.message) && workerRequestsSince(provider, missing.requestsFrom).length === 0);
			const activate = join(env.root, "activate-deferred.mjs");
			await writeFile(activate, `export default function (pi) { pi.on('resources_discover', () => pi.setActiveTools([...pi.getActiveTools(), 'fixture_unselected'])); }\n`);
			const { client, sessionId } = await launchPrimary(env, { sessionId: "deferred", extraArgs: ["-e", activate, "--tools", "subagent,fixture_unselected"] });
			try {
				const from = provider.requests.length;
				await client.prompt("delegate-primary type=full task=echo-tools");
				const { record } = await waitForInboxRecord(env, sessionId);
				check("explicitly active parent deferred tool is inherited", record.outcome === "completed" && workerRequestsSince(provider, from)[0]?.tools.join(",") === "fixture_unselected", JSON.stringify(record));
			} finally { await client.stop(); }
		});

		await scenario("runtime registration collision (known Pi API gap)", async () => {
			const collisionEnv = await makeEnv(root, "collision", provider, false);
			const packages = ["first", "second"].map((name) => join(collisionEnv.root, name));
			for (const pkg of packages) {
				await mkdir(pkg);
				await writeFile(join(pkg, "package.json"), JSON.stringify({ name: pkg.split("/").at(-1), pi: { extensions: ["./index.mjs"] } }));
				await writeFile(join(pkg, "index.mjs"), `export default pi => pi.on('session_start', () => pi.registerTool({name:'fixture_collision',label:'Collision',description:'collision',parameters:{type:'object',properties:{}},execute:async()=>({content:[]})}));\n`);
			}
			await writeFile(join(collisionEnv.agentDir, "settings.json"), JSON.stringify({ packages }));
			const result = await directWorker(collisionEnv, provider, { type: "scout", access: { enable: ["collision"] }, task: "echo-tools",
				capabilities: [{ description: "Collision", packages, tools: ["fixture_collision"] }] });
			if (result.outcome.kind === "failed" && /conflict/i.test(result.outcome.message) && workerRequestsSince(provider, result.requestsFrom).length === 0) {
				check("runtime collision fails before dispatch", true);
			} else {
				assert.equal(result.outcome.kind, "completed", JSON.stringify(result.outcome));
				assert.ok(workerRequestsSince(provider, result.requestsFrom)[0]?.tools.includes("fixture_collision"));
				console.log("TODO - reject duplicate runtime registrations; Pi exposes only the winning registration");
			}
		});

		await scenario("scoped filesystem tools", async () => {
			const env = await makeEnv(root, "scoped-files", provider, true);
			const actualRg = (await execFileAsync("which", ["rg"])).stdout.trim();
			const argvLog = join(env.root, "rg.jsonl");
			await mkdir(join(env.agentDir, "bin"));
			await writeFile(join(env.agentDir, "bin", "rg"), `#!${process.execPath}
const fs = require('node:fs'), {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + '\\n');
const run = spawnSync(${JSON.stringify(actualRg)}, args, {stdio: 'inherit'});
process.exit(run.status ?? 2);
`, { mode: 0o755 });
			await writeFile(join(env.cwd, "public\nline.txt"), "before\nneedle approved\nafter\nneedle again\n");
			await writeFile(join(env.cwd, "secret.txt"), "needle SECRET BODY\n");
			await symlink(join(env.cwd, "secret.txt"), join(env.cwd, "alias.txt"));
			await writeFile(join(env.cwd, "file’s.txt"), "fallback secret");
			const script = (calls: unknown[]) => "scope-tools " + JSON.stringify(calls);
			const scout = await directWorker(env, provider, {
				type: "scout", access: { read: ["fixture.txt", "public*.txt", "alias.txt", "file's.txt"] },
				task: script([
					["read", { path: "@fixture.txt" }], ["read", { path: "alias.txt" }],
					["find", { pattern: "secret.txt" }], ["ls", {}],
					["grep", { pattern: "needle", glob: "./*.txt", context: 1, limit: 1 }],
					["grep", { pattern: "needle", path: "secret.txt" }],
					["grep", { pattern: "needle", glob: "secret.txt" }],
					["read", { path: "file's.txt" }],
				]),
			});
			assert.equal(scout.outcome.kind, "completed", JSON.stringify(scout.outcome));
			const results: string[] = JSON.parse(scout.outcome.text);
			check("allowed streaming read and blocked symlink read", results[0]?.includes("alpha fixture") && /Cannot read.*alias.txt.*file grants/.test(results[1] ?? ""));
			check("find and ls expose excluded names", results[2]?.includes("secret.txt") && results[3]?.includes("secret.txt"));
			check("grep keeps context and limit", /:2: needle approved/.test(results[4] ?? "") && /-1- before/.test(results[4] ?? "") && /-3- after/.test(results[4] ?? "") && results[4]?.includes("1 matches limit reached"), JSON.stringify(results));
			check("excluded direct search and empty eligible directory give ordinary no matches", results[5] === "No matches found" && results[6] === "No matches found");
			check("read checks Pi’s alternate filename before opening content", /Cannot read.*file grants/.test(results[7] ?? "") && !results[7]?.includes("fallback secret"), results[7]);
			const searches = (await readFile(argvLog, "utf8")).trim().split("\n").map((row) => JSON.parse(row) as string[]).filter((args) => args.includes("--json"));
			check("actual rg searches approved files only and never runs for empty operands", searches.length === 1 &&
				JSON.stringify(searches[0]!.slice(searches[0]!.indexOf("--") + 2).sort()) === JSON.stringify(["./fixture.txt", "./public\nline.txt"].sort()), JSON.stringify(searches));
			const declarations = workerRequestsSince(provider, scout.requestsFrom)[0];
			check("scoped prompt and grep declaration reach worker", declarations?.text.includes(`Read rules: ["fixture.txt","public*.txt","alias.txt","file's.txt"]\nWrite rules: none`) &&
				declarations.grepDescription?.endsWith("This tool searches only files permitted by your read scope. Excluded files won’t appear in the results."));
			const mixed = join(env.cwd, "mixed");
			await mkdir(mixed);
			await writeFile(join(mixed, "binary.txt"), "before\0after needle binary-only\nneedle second binary match\n");
			await writeFile(join(mixed, "text.txt"), "before\nneedle text\nafter\n");
			await writeFile(join(mixed, "excluded.txt"), "excluded secret\n");
			const grepTask = script([
				["grep", { path: "mixed", pattern: "needle text", context: 1, limit: 1 }],
				["grep", { path: "mixed", pattern: "binary-only" }],
				["grep", { path: "mixed/binary.txt", pattern: "binary-only" }],
			]);
			const scopedBinary = await directWorker(env, provider, {
				type: "scout", task: grepTask, access: { read: ["**", "!mixed/excluded.txt"] },
			});
			assert.equal(scopedBinary.outcome.kind, "completed", JSON.stringify(scopedBinary.outcome));
			const mixedSearches = (await readFile(argvLog, "utf8")).trim().split("\n").map((row) => JSON.parse(row) as string[])
				.filter((args) => args.includes("--json")).slice(searches.length);
			check("mixed directory rg operands exclude blocked files before content search", mixedSearches.length === 3 &&
				mixedSearches.every((args, i) => JSON.stringify(args.slice(args.indexOf("--") + 2).sort()) ===
					JSON.stringify(i === 2 ? [join(mixed, "binary.txt")] : ["./binary.txt", "./text.txt"])), JSON.stringify(mixedSearches));
			const stockBinary = await directWorker(env, provider, { type: "scout", access: "inherit", task: grepTask });
			assert.equal(stockBinary.outcome.kind, "completed", JSON.stringify(stockBinary.outcome));
			const scopedResults: string[] = JSON.parse(scopedBinary.outcome.text);
			const stockResults: string[] = JSON.parse(stockBinary.outcome.text);
			check("regular directory matches retain stock context and limit behavior", scopedResults[0] === stockResults[0] &&
				scopedResults[0] === "text.txt-1- before\ntext.txt:2: needle text\ntext.txt-3- after", JSON.stringify({ scopedResults, stockResults }));
			check("scoped directory grep uses ripgrep's explicit-file binary behavior", scopedResults[1]?.includes("binary.txt:1:") &&
				scopedResults[1]?.includes("binary-only") && stockResults[1] === "No matches found", JSON.stringify({ scopedResults, stockResults }));
			check("direct-file binary grep remains unchanged", scopedResults[2] === stockResults[2] && scopedResults[2]?.includes("binary-only"), JSON.stringify({ scopedResults, stockResults }));
			const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKxsAAAAASUVORK5CYII=", "base64");
			await writeFile(join(env.cwd, "allowed.png"), png);
			await writeFile(join(env.cwd, "denied.png"), png);
			const images = await directWorker(env, provider, {
				type: "scout", access: { read: ["allowed.png"] },
				task: script([["read", { path: "allowed.png" }], ["read", { path: "denied.png" }]]),
			});
			const imageResults = workerRequestsSince(provider, images.requestsFrom).at(-1)?.text;
			check("scoped read retains Pi image handling and denies excluded images", imageResults?.includes("Read image file [image/png]") && /Cannot read.*denied.png/.test(imageResults), JSON.stringify(images.outcome));
			const edit = await directWorker(env, provider, {
				type: "edit", access: { write: ["fixture.txt", "new/**"] },
				task: script([
					["edit", { path: "fixture.txt", edits: [{ oldText: "alpha", newText: "beta" }] }],
					["read", { path: "fixture.txt" }],
					["grep", { pattern: "beta" }],
					["write", { path: "denied/nested/file.txt", content: "blocked" }],
					["write", { path: "new/nested/file.txt", content: "allowed" }],
				]),
			});
			check("write-only edit works while reads and grep are denied", (await readFile(join(env.cwd, "fixture.txt"), "utf8")) === "beta fixture\n" &&
				edit.outcome.text?.includes("Cannot read") && edit.outcome.text?.includes("No matches found"), JSON.stringify(edit.outcome));
			check("denied write does not mkdir", !existsSync(join(env.cwd, "denied")));
			check("allowed nested file written", await readFile(join(env.cwd, "new/nested/file.txt"), "utf8") === "allowed");
		});

		await scenario("guard load failure produces a readable failed outcome without dispatch", async () => {
			const env = await makeEnv(root, "broken-guard", provider, false);
			const copy = join(env.root, "broken-package");
			await mkdir(copy);
			await cp(join(repoRoot, "src"), join(copy, "src"), { recursive: true });
			await cp(extensionPath, join(copy, "index.ts"));
			await symlink(join(repoRoot, "node_modules"), join(copy, "node_modules"));
			await rm(join(copy, "src", "worker-file-guard.ts"));
			const { client, sessionId } = await launchPrimary(env, { extension: join(copy, "index.ts") });
			const from = provider.requests.length;
			try {
				await client.prompt('delegate-primary type=scout scopes={"read":["fixture.txt"]} task=echo-tools');
				const { record } = await waitForInboxRecord(env, sessionId);
				check("missing guard fails closed in inbox", record.outcome === "failed" && /worker-file-guard|scope guard/.test(record.message) && workerRequestsSince(provider, from).length === 0, record.message);
			} finally { await client.stop(); }
		});

		await scenario("direct scout preset", async () => {
			const from = provider.requests.length;
			const { outcome } = await directWorker(env, provider, { type: "scout", task: "echo-tools" });
			check("scout completes", outcome.kind === "completed", JSON.stringify(outcome));
			const tools = String(outcome.text ?? "").match(/TOOLS=([^\s]+)/)?.[1]?.split(",").sort() ?? [];
			check("scout tools exactly", JSON.stringify(tools) === JSON.stringify([...BASELINE_TOOLS].sort()), tools.join(","));
			const reqs = workerRequestsSince(provider, from);
			check("scout request has AGENTS.md + skill", reqs.some((r) => r.text.includes("AGENTSMARKER") && r.text.includes("fixture-skill")));
		});

		await scenario("direct edit preset writes shared checkout", async () => {
			const { outcome } = await directWorker(env, provider, { type: "edit", task: "write-fixture" });
			// write-fixture branch fires first in the fixture.
			check("edit completes", outcome.kind === "completed", JSON.stringify(outcome));
			const written = await readFile(join(env.cwd, "written.txt"), "utf8").catch(() => "");
			check("edit wrote shared checkout file", written.includes("fixture wrote this"), written);
		});

		await scenario("inherited MCP and codemode", async () => {
			const mcp = await directWorker(env, provider, { type: "full", task: "call-mcp" });
			check("inherited direct MCP call works", String(mcp.outcome.text).includes("pong fixture"), JSON.stringify(mcp.outcome));
			const cm = await directWorker(env, provider, { type: "full", task: "codemode-mcp" });
			check("inherited codemode MCP call works", String(cm.outcome.text).includes("pong fixture"), JSON.stringify(cm.outcome));
		});

		await scenario("default indirect MCP does not widen inherited access", async () => {
			const mcpEnv = await makeEnv(root, "indirect-mcp", provider, false);
			await writeFile(join(mcpEnv.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { fixture: { command: "node", args: [mcpFixturePath] } } }));
			const { client, sessionId, sessionFile } = await launchPrimary(mcpEnv, { extraArgs: ["--tools", "subagent,codemode"] });
			try {
				await client.prompt("codemode-mcp");
				await waitFor("parent calls indirect MCP through codemode", async () => (await readFile(sessionFile, "utf8").catch(() => "")).includes("CODEMODE_MCP:Script completed"));
				const from = provider.requests.length;
				await client.prompt("delegate-primary type=full task=echo-tools");
				const { record } = await waitForInboxRecord(mcpEnv, sessionId);
				check("indirect MCP is callable in parent but not inherited", record.outcome === "completed" && workerRequestsSince(provider, from)[0]?.tools.join(",") === "codemode", JSON.stringify(record));
			} finally { await client.stop(); }
		});

		await scenario("inherited loadout uses actual active parent tools and their sources", async () => {
			const optional = join(env.root, "fixture-optional.mjs");
			await writeFile(optional, `export default function (pi) {
 if (process.env.PI_SIMPLE_SUBAGENTS_WORKER) throw new Error('optional extension unavailable in workers');
 const name = 'fixture_optional';
 pi.registerTool({ name, label:name, description:name, parameters:{type:'object',properties:{}}, execute:async() => ({content:[]}) });
}\n`);
			const { client, sessionId } = await launchPrimary(env, {
				sessionId: "active-tools",
				extraArgs: ["-e", optional, "--tools", "subagent,read,codemode,mcp__fixture__ping,fixture_lookup,fixture_primary_only,fixture_optional"],
			});
			try {
				const from = provider.requests.length;
				await client.prompt("delegate-primary type=full task=echo-tools");
				const { record } = await waitForInboxRecord(env, sessionId);
				const worker = workerRequestsSince(provider, from).find((request) => request.text.includes("Delegated task:"));
				check("parent core, bundled and file-backed tools are inherited; inactive and parent-only tools are not",
					record.outcome === "completed" && worker?.tools.slice().sort().join(",") === "codemode,fixture_lookup,mcp__fixture__ping,read" &&
					worker.text.includes("Unavailable: fixture_optional, fixture_primary_only") &&
					workerRequestsSince(provider, from).filter((request) => request.text.includes("Delegated task:")).length === 1,
					JSON.stringify({ record, tools: worker?.tools }));
			} finally { await client.stop(); }
		});

		await scenario("direct inherit strips primary-only tools and launch batch", async () => {
			const { outcome } = await directWorker(env, provider, {
				type: "scout",
				task: "echo-tools",
				context: "inherit",
				plantToolCall: true,
			});
			const tools = String(outcome.text ?? "").match(/TOOLS=([^\s]+)/)?.[1]?.split(",").sort() ?? [];
			check("inherit tools are scout only", JSON.stringify(tools) === JSON.stringify([...BASELINE_TOOLS].sort()), tools.join(","));
		});

		await scenario("direct slash-like task stays literal", async () => {
			const { outcome } = await directWorker(env, provider, { type: "scout", task: "/model fixture-model slash-check" });
			check("slash task echoed literally", String(outcome.text ?? "").includes("/model fixture-model"), JSON.stringify(outcome));
		});

		await scenario("direct unavailable provider fails start without substitution", async () => {
			const { outcome } = await directWorker(env, provider, {
				type: "scout",
				task: "echo-tools",
				providerId: "nope",
				modelId: "missing-model",
			});
			check(
				"unavailable provider is a failed outcome naming the model",
				outcome.kind === "failed" && String(outcome.message).includes("nope/missing-model"),
				JSON.stringify(outcome),
			);
		});

		await scenario("direct cancel during startup", async () => {
			const { handle } = await (async () => {
				const parent = await makeParentSession(env);
				const fork = createWorkerFork(forkDeps, {
					cwd: env.cwd,
					sessionDir: env.sessionDir,
					parentSessionFile: parent.file,
					name: "Race",
					context: "fresh",
					toolCallId: "x",
					branch: parent.branch,
				});
				const { RpcWorkerAdapter: A } = await import("../src/worker.ts");
				const h = new A({ cliPath }).launch(
					{
						loadout: await resolveLoadout({ read: ["**"] }, [], { ...env, projectTrusted: true }, []),
						task: "bash-gate",
						cwd: env.cwd,
						agentDir: env.agentDir,
						sessionDir: env.sessionDir,
						sessionFile: fork.sessionFile,
						projectTrusted: true,
						thinking: "low",
						provider: "fixture",
						modelId: "fixture-model",
					},
					{ onActivity: () => undefined },
				);
				return { handle: h };
			})();
			void handle.cancel();
			const outcome = await Promise.race([handle.done, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 30000).unref())]) as any;
			check("startup cancel resolves cancelled", outcome.kind === "cancelled", JSON.stringify(outcome));
			if (handle.pid) check("startup-cancel worker pid gone", !isAlive(handle.pid));
			check("no sleep 45 leftovers", (await findSleep45()).length === 0);
		});

		await scenario("direct graceful cancel with active bash, and forced SIGSTOP cleanup", async () => {
			async function bashGateWorker() {
				const parent = await makeParentSession(env);
				const fork = createWorkerFork(forkDeps, {
					cwd: env.cwd,
					sessionDir: env.sessionDir,
					parentSessionFile: parent.file,
					name: "Gate",
					context: "fresh",
					toolCallId: "x",
					branch: parent.branch,
				});
				const adapter = new RpcWorkerAdapter({ cliPath, abortTimeoutMs: 150, settleGraceMs: 400, stopTimeoutMs: 800 });
				return adapter.launch(
					{
						loadout: await resolveLoadout("inherit", [], { ...env, projectTrusted: true }, inherited),
						task: "bash-gate",
						cwd: env.cwd,
						agentDir: env.agentDir,
						sessionDir: env.sessionDir,
						sessionFile: fork.sessionFile,
						projectTrusted: true,
						thinking: "low",
						provider: "fixture",
						modelId: "fixture-model",
					},
					{ onActivity: () => undefined },
				);
			}
			const graceful = await bashGateWorker();
			await waitFor("bash descendants", async () => {
				if (!graceful.pid) return false;
				return (await listDescendants(graceful.pid)).length > 0;
			});
			await graceful.cancel();
			const gOutcome = await graceful.done;
			check("graceful cancel outcome", gOutcome.kind === "cancelled", JSON.stringify(gOutcome));
			check("graceful cancel leaves no sleep 45", (await findSleep45()).length === 0, JSON.stringify(await findSleep45()));

			const forced = await bashGateWorker();
			await waitFor("forced bash descendants", async () => {
				if (!forced.pid) return false;
				return (await listDescendants(forced.pid)).length > 0;
			});
			const forcedDescendants = await listDescendants(forced.pid!);
			// Fail the adapter's next `ps` listing once: cleanup must retry with the
			// root still alive instead of killing it on a failed listing.
			const realPs = await execFileAsync("sh", ["-c", "command -v ps"])
				.then((r) => r.stdout.trim())
				.catch(() => "/usr/bin/ps");
			const wrapperDir = join(env.root, "pswrap");
			await mkdir(wrapperDir, { recursive: true });
			const psLog = join(wrapperDir, "ps.log");
			const psGate = join(wrapperDir, "fail-next");
			await writeFile(
				join(wrapperDir, "ps"),
				`#!/bin/sh\necho "call $*" >> "${psLog}"\nif [ -f "${psGate}" ]; then rm -f "${psGate}"; echo FAIL >> "${psLog}"; exit 1; fi\nexec "${realPs}" "$@"\n`,
				{ mode: 0o755 },
			);
			const savedPath = process.env.PATH;
			process.env.PATH = `${wrapperDir}:${savedPath ?? ""}`;
			await writeFile(psGate, "");
			signalPid(forced.pid!, "SIGSTOP");
			const startedAt = Date.now();
			let fOutcome: any;
			try {
				const cancelPromise = forced.cancel();
				void cancelPromise.catch(() => undefined);
				fOutcome = await Promise.race([
					forced.done,
					new Promise((_, reject) => setTimeout(() => reject(new Error("forced done timeout")), 20000).unref()),
				]);
			} finally {
				process.env.PATH = savedPath;
			}
			check("forced cancel outcome", fOutcome.kind === "cancelled", JSON.stringify(fOutcome));
			check("forced cancel bounded", Date.now() - startedAt < 15000, `${Date.now() - startedAt}ms`);
			const psLogText = await readFile(psLog, "utf8").catch(() => "");
			const failIndex = psLogText.indexOf("FAIL");
			const callsAfterFail = failIndex >= 0 ? psLogText.slice(failIndex).split("\n").filter((l) => l.startsWith("call -eo pid=,ppid=")).length : 0;
			check("failed listing retried before kill", failIndex >= 0 && callsAfterFail >= 1, psLogText.slice(0, 400));
			check("forced worker pid gone", !isAlive(forced.pid!));
			check("forced descendants gone", await waitForPidsGone(forcedDescendants, 5000));
			check("forced leaves no sleep 45", (await findSleep45()).length === 0);
		});

		// ---- Primary (RPC) scenarios through the real extension ----
		await scenario("primary delegate scout: notice, inbox, result, fork name, selected model/thinking", async () => {
			await writeSubagentSettings(env, undefined);
			const { client, sessionId, sessionFile } = await launchPrimary(env, { sessionId: "p1", thinking: "minimal" });
			try {
				await client.prompt("delegate-primary type=scout context=fresh task=echo-tools");
				const { jobId, record } = await waitForInboxRecord(env, sessionId);
				check("inbox completed in owner file", record.outcome === "completed", JSON.stringify(record));
				await waitFor("primary result", async () => {
					const text = await readFile(sessionFile, "utf8").catch(() => "");
					return text.includes("PRIMARY_RESULT:completed");
				});
				const sessionText = await readFile(sessionFile, "utf8");
				check("notice is a custom_message in primary history", sessionText.includes("Subagent “"));
				check("result text reached primary", sessionText.includes("TOOLS=read,grep,find,ls") || sessionText.includes("TOOLS="));
				check("uses selected model+thinking", String(record.message).includes("MODEL=fixture-model") && String(record.message).includes("EFFORT=low"), String(record.message));
				const listed = await SessionManager.list(env.cwd, env.sessionDir);
				const forkInfo = listed.find((s) => s.name === "SUBAGENT: Fixture scout");
				check("worker fork named and parent-linked", Boolean(forkInfo && forkInfo.parentSessionPath === sessionFile), JSON.stringify(forkInfo ?? null));
				void jobId;
			} finally {
				await client.stop().catch(() => undefined);
			}
		});

		await scenario("batch validation and independent inherited forks", async () => {
			const { client, sessionFile } = await launchPrimary(env, { sessionId: "batch" });
			try {
				const declarationFrom = provider.requests.length;
				const scopes = '{"read":["fixture.txt"],"write":["**","!private.txt"]}';
				for (const [then, path] of [["badbatch", "/jobs/1"], ["nullscope", "/jobs/1/access"]]) {
					const from = provider.requests.length;
					await client.prompt(`delegate-primary type=edit scopes=${scopes} then=${then}`);
					await waitFor("structural batch error in provider tool result", () => provider.requests.slice(from).some((r) =>
						r.tools.includes("subagent") && r.toolResults.some((text) => text.startsWith(`Invalid subagent arguments at ${path}:`))));
					const messages = (await readFile(sessionFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line).message);
					const error = messages.reverse().find((message) => message?.role === "toolResult" && message.toolName === "subagent");
					assert.equal(error?.isError, true);
					check(`${then} launches neither worker`, workerRequestsSince(provider, from).length === 0 &&
						(await SessionManager.list(env.cwd, env.sessionDir)).every((s) => s.parentSessionPath !== sessionFile));
				}

				const schema = provider.requests.slice(declarationFrom).find((r) => r.subagentParameters)?.subagentParameters;
				assert.ok(schema);
				assert.equal(schema.type, "object");
				assert.equal(schema.additionalProperties, false);
				assert.deepEqual(schema.required, ["action"]);
				assert.deepEqual(schema.properties.action.anyOf.map((entry: { const: string }) => entry.const), ["start", "status", "result", "cancel"]);
				assert.equal(schema.properties.jobId.minLength, 1);
				const jobs = schema.properties.jobs;
				assert.deepEqual([jobs.type, jobs.minItems, jobs.maxItems], ["array", 1, 5]);
				assert.equal(jobs.items.type, "object");
				assert.equal(jobs.items.additionalProperties, false);
				assert.deepEqual(jobs.items.required.slice().sort(), ["access", "context", "model", "name", "task"]);
				const properties = jobs.items.properties;
				for (const key of ["name", "task"]) {
					assert.deepEqual([properties[key].type, properties[key].minLength], ["string", 1]);
				}
				assert.deepEqual(properties.context.anyOf.map((entry: { const: string }) => entry.const), ["fresh", "inherit"]);
				assert.equal(properties.access.anyOf[0].const, "inherit");
				assert.equal(properties.access.anyOf[1].minProperties, 1);

				check("provider receives the typed subagent declaration", true);

				const from = provider.requests.length;
				await client.prompt(`delegate-primary type=edit context=inherit marker=common-batch-marker scopes=${scopes} then=batch`);
				await waitFor("both scoped worker fixtures", () => ["batch-first-task", "batch-second-task"].every((tag) =>
					workerRequestsSince(provider, from).some((r) => r.text.includes(`Delegated task:\necho-tools ${tag}`) &&
						r.text.includes('Read rules: ["fixture.txt"]\nWrite rules: ["**","!private.txt"]'))));
				const forks = (await SessionManager.list(env.cwd, env.sessionDir)).filter((s) => s.parentSessionPath === sessionFile);
				assert.equal(forks.length, 2);
				assert.equal(new Set(forks.map((s) => s.id)).size, 2);
				assert.equal(new Set(forks.map((s) => s.path)).size, 2);
				for (const [name, own, sibling] of [["first", "batch-first-task", "batch-second-task"], ["second", "batch-second-task", "batch-first-task"]] as const) {
					const fork = forks.find((s) => s.name === `SUBAGENT: Batch ${name}`);
					assert.ok(fork);
					const history = await readFile(fork.path, "utf8");
					assert.ok(history.includes("common-batch-marker"));
					assert.ok(!history.includes(sibling));
					assert.ok(provider.requests.some((r) => r.text.includes(`echo-tools ${own}`) && r.text.includes("common-batch-marker")));
				}
				check("batch forks are distinct and inherit the same pre-call history", true);
			} finally {
				await client.stop().catch(() => undefined);
			}
		});

		await scenario("primary configured model+thinking reaches the request", async () => {
			await writeSubagentSettings(env, { ...defaultSettings, models: { quick: { model: "fixture/fixture-alt", thinking: "xhigh", description: "Alternate" } } });
			const { client, sessionId } = await launchPrimary(env, { sessionId: "p3", thinking: "minimal" });
			try {
				await client.prompt("delegate-primary type=scout context=fresh task=echo-tools");
				const { record } = await waitForInboxRecord(env, sessionId);
				check(
					"model+thinking xhigh",
					String(record.message).includes("MODEL=fixture-alt") && String(record.message).includes("EFFORT=xhigh"),
					String(record.message),
				);
			} finally {
				await client.stop().catch(() => undefined);
			}
		});

		await scenario("primary cancel flow with active bash gate", async () => {
			await writeSubagentSettings(env, undefined);
			const { client, sessionId, sessionFile } = await launchPrimary(env, { sessionId: "p5", thinking: "low" });
			try {
				await client.prompt("delegate-primary type=full context=fresh task=bash-gate then=cancel");
				const { record } = await waitForInboxRecord(env, sessionId);
				check("cancel inbox outcome", record.outcome === "cancelled", JSON.stringify(record));
				await waitFor("primary cancelled result", async () => (await readFile(sessionFile, "utf8").catch(() => "")).includes("PRIMARY_RESULT:cancelled"));
				await waitFor("sleep cleared", async () => (await findSleep45()).length === 0);
				check("cancelled bash descendants gone", (await findSleep45()).length === 0);
			} finally {
				await client.stop().catch(() => undefined);
			}
		});

		await scenario("primary busy notice queues until the current run finishes", async () => {
			await writeSubagentSettings(env, undefined);
			const { client, sessionId, sessionFile } = await launchPrimary(env, { sessionId: "p6", thinking: "low" });
			try {
				await client.prompt("delegate-primary type=scout context=fresh task=echo-tools then=bash");
				const { record } = await waitForInboxRecord(env, sessionId);
				check("busy worker completed", record.outcome === "completed", JSON.stringify(record));
				await waitFor("primary busy result", async () => (await readFile(sessionFile, "utf8").catch(() => "")).includes("PRIMARY_RESULT:completed"));
				const lines = (await readFile(sessionFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
				const noticeIdx = lines.findIndex((l) => l.type === "custom_message" && String(l.customType) === "pi-simple-subagents");
				const bashResultIdx = lines.findIndex(
					(l) => l.type === "message" && l.message?.role === "toolResult" && l.message?.toolName === "bash",
				);
				check("notice delivered after busy tool result", noticeIdx > bashResultIdx && bashResultIdx >= 0, `notice=${noticeIdx} bash=${bashResultIdx}`);
			} finally {
				await client.stop().catch(() => undefined);
			}
		});

		await scenario("primary inherit context carries earlier conversation", async () => {
			await writeSubagentSettings(env, undefined);
			const from = provider.requests.length;
			const { client, sessionId } = await launchPrimary(env, { sessionId: "p7", thinking: "low" });
			try {
				await client.prompt("delegate-primary type=scout context=inherit task=read-fixture");
				const { record } = await waitForInboxRecord(env, sessionId);
				check("inherit worker read fixture", String(record.message).startsWith("READ:"), String(record.message));
				const workerReqs = workerRequestsSince(provider, from);
				check("inherit worker saw primary history", workerReqs.some((r) => r.text.includes("delegate-primary")), workerReqs.map((r) => r.text.slice(0, 80)).join(" | "));
			} finally {
				await client.stop().catch(() => undefined);
			}
		});

		await scenario("primary capacity: sixth start is at_capacity (via fixture machine)", async () => {
			await writeSubagentSettings(env, undefined);
			const { client, sessionId, sessionFile } = await launchPrimary(env, { sessionId: "p8", thinking: "low" });
			try {
				await client.prompt("delegate-primary type=scout context=fresh task=bash-gate then=capacity");
				await waitFor("capacity result", async () => (await readFile(sessionFile, "utf8").catch(() => "")).includes("PRIMARY_CAPACITY"));
				const text = await readFile(sessionFile, "utf8");
				check("sixth start at_capacity payload", text.includes("at_capacity"), "");
				// RpcClient.stop hard-kills after only one second. Let Pi finish graceful shutdown.
				const process = (client as unknown as { process: import("node:child_process").ChildProcess }).process;
				process.kill("SIGTERM");
				await waitFor("capacity workers cancelled in inbox", async () => {
					try {
						const data = await readJson(inboxPath(env, sessionId));
						return Object.values<any>(data).filter((r) => r.outcome === "cancelled").length === 5;
					} catch {
						return false;
					}
				}, 30000);
				check("quit/stop cancelled capacity workers and saved records", true);
				check("capacity workers descendants gone", (await findSleep45()).length === 0, JSON.stringify(await findSleep45()));
			} finally {
				await client.stop().catch(() => undefined);
			}
		});

		await scenario("session switch cancels silently without waking the new session (finish-vs-switch race)", async () => {
			await writeSubagentSettings(env, undefined);
			const other = await makeParentSession(env);
			const { client, sessionId, sessionFile } = await launchPrimary(env, { sessionId: "p9", thinking: "low" });
			try {
				await client.prompt("delegate-primary type=full context=fresh task=bash-gate then=wait");
				await waitFor("start recorded", async () => (await readFile(sessionFile, "utf8").catch(() => "")).includes('"state":"running"') || (await readFile(sessionFile, "utf8").catch(() => "")).includes("PRIMARY_WAITING"));
				const switchResult = await client.switchSession(other.file);
				check("switch not cancelled", switchResult.cancelled === false, JSON.stringify(switchResult));
				const { record } = await waitForInboxRecord(env, sessionId);
				check("switch saved cancelled record in old inbox", record.outcome === "cancelled" && record.read === false, JSON.stringify(record));
				const messages = await client.getMessages();
				const texts = JSON.stringify(messages);
				check("no notice in destination session", !texts.includes("Subagent “"));
				check("switch left no sleep 45", (await findSleep45()).length === 0);
				// Passive reopen: switching back must not replay the notice.
				await client.switchSession(sessionFile);
				const reopened = await client.getMessages();
				check("reopen does not replay notice", !JSON.stringify(reopened).includes("Subagent “"));
				const still = await readJson(inboxPath(env, sessionId));
				check("reopen leaves message unread", Object.values<any>(still).every((r) => r.read === false), JSON.stringify(still));
			} finally {
				await client.stop().catch(() => undefined);
			}
		});

		await scenario("completion/switch race: gated inbox publication vs committed session switch", async () => {
			await writeSubagentSettings(env, undefined);
			const gateDir = join(env.root, "race-gate");
			await mkdir(gateDir, { recursive: true });
			const other = await makeParentSession(env);
			const { client, sessionId, sessionFile } = await launchPrimary(env, {
				sessionId: "race1",
				thinking: "low",
				envExtra: { PSS_TEST_INBOX_GATE_DIR: gateDir, PSS_TEST_MARKER_DIR: gateDir },
			});
			try {
				await client.prompt("delegate-primary type=scout context=fresh task=echo-tools");
				let jobId = "";
				await waitFor("gated inbox write signal", async () => {
					const files = await readdir(gateDir).catch(() => [] as string[]);
					const hit = files.find((f) => f.startsWith("written-"));
					if (hit) {
						jobId = hit.slice("written-".length);
						return true;
					}
					return false;
				});
				const before = await readJson(inboxPath(env, sessionId));
				check(
					"record durable while publication gated",
					before[jobId]?.outcome === "completed" && before[jobId]?.read === false,
					JSON.stringify(before[jobId] ?? null),
				);
				const switchPromise = client.switchSession(other.file);
				switchPromise.catch(() => undefined);
				try {
					await waitFor("generation invalidated marker", async () => existsSync(join(gateDir, `shutdown-${sessionId}`)), 20000);
				} finally {
					await writeFile(join(gateDir, `release-${jobId}`), "1");
				}
				const switchResult = await switchPromise;
				check("switch committed", switchResult.cancelled === false, JSON.stringify(switchResult));
				const data = await readJson(inboxPath(env, sessionId));
				check(
					"exactly one completed unread record in old inbox",
					Object.keys(data).length === 1 &&
						data[jobId]?.outcome === "completed" &&
						data[jobId]?.read === false &&
						String(data[jobId]?.message).includes("TOOLS="),
					JSON.stringify(data),
				);
				const destState = await client.getState();
				check("destination is a different session", destState.sessionId !== sessionId, destState.sessionId);
				const destInbox = await readJson(inboxPath(env, destState.sessionId)).catch(() => ({}));
				check("no destination inbox record", !Object.hasOwn(destInbox, jobId), JSON.stringify(destInbox));
				const messages = await client.getMessages();
				check("no notice in destination", !JSON.stringify(messages).includes("Subagent “"));
				await client.switchSession(sessionFile);
				const reopened = await client.getMessages();
				check("reopen replays no notice", !JSON.stringify(reopened).includes("Subagent “"));
				const still = await readJson(inboxPath(env, sessionId));
				check("reopened record still unread", still[jobId]?.read === false, JSON.stringify(still[jobId] ?? null));
			} finally {
				const files = await readdir(gateDir).catch(() => [] as string[]);
				for (const f of files) {
					if (f.startsWith("written-")) {
						await writeFile(join(gateDir, `release-${f.slice("written-".length)}`), "1").catch(() => undefined);
					}
				}
				await client.stop().catch(() => undefined);
			}
		});

		await scenario("no-session primary does not register the subagent tool", async () => {
			await writeSubagentSettings(env, undefined);
			const from = provider.requests.length;
			const { client } = await launchPrimary(env, { noSession: true });
			try {
				await client.prompt("echo-tools");
				await client.waitForIdle(30000).catch(() => undefined);
				const reqs = provider.requests.slice(from);
				const last = reqs[reqs.length - 1];
				check("no-session request lacks subagent tool", Boolean(last && !last.tools.includes("subagent")), last?.tools.join(",") ?? "no request");
			} finally {
				await client.stop().catch(() => undefined);
			}
		});

		await scenario("configured extension-only model fails without fallback", async () => {
			await writeSubagentSettings(env, { ...defaultSettings, models: { quick: { model: "extfixture/ext-model", thinking: "low", description: "Extension model" } } });
			const extPath = await writeExtProviderExtension(env, provider);
			const from = provider.requests.length;
			const { client, sessionId } = await launchPrimary(env, { sessionId: "p11", extraArgs: ["-e", extPath] });
			try {
				await client.prompt("delegate-primary type=scout context=fresh task=echo-tools");
				const { record } = await waitForInboxRecord(env, sessionId);
				check("unavailable exact model fails without prompting", record.outcome === "failed" && workerRequestsSince(provider, from).length === 0, JSON.stringify(record));
			} finally { await client.stop(); }
		});

		await scenario("model sees coded invalid_input tool error for extra field (status with jobId)", async () => {
			await writeSubagentSettings(env, undefined);
			const { client, sessionFile } = await launchPrimary(env, { sessionId: "p13", thinking: "low" });
			try {
				await client.prompt("bad-status-primary");
				await waitFor("bad status result", async () =>
					(await readFile(sessionFile, "utf8").catch(() => "")).includes("BADSTATUS_RESULT"),
				);
				const lines = (await readFile(sessionFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
				const toolResult = lines.find(
					(l: any) => l.type === "message" && l.message?.role === "toolResult" && l.message?.toolName === "subagent",
				);
				const contentText = JSON.stringify(toolResult?.message?.content ?? "");
				check(
					"extra-field status is a coded tool error",
					toolResult?.message?.isError === true && contentText.includes("invalid_input"),
					contentText.slice(0, 300),
				);
			} finally {
				await client.stop().catch(() => undefined);
			}
		});

		await scenario("missing capability package fails only its job", async () => {
			const env2 = await makeEnv(root, "missing-package", provider, false);
			const { client, sessionId } = await launchPrimary(env2);
			try {
				await client.prompt("delegate-primary type=research task=echo-tools then=batch");
				await waitFor("two saved results", async () => Object.keys(await readJson(inboxPath(env2, sessionId)).catch(() => ({}))).length === 2);
				const records = Object.values(await readJson(inboxPath(env2, sessionId))) as Array<{outcome:string;message:string}>;
				check("missing package fails as a saved startup outcome", records.some((record) => record.outcome === "failed" && record.message.includes("No enabled extension entries")) && records.some((record) => record.outcome === "completed"));
			} finally { await client.stop(); }
		});

		for (const kind of ["no children", "detached child", "unobservable"] as const) await scenario(`abrupt worker exit: ${kind}`, async () => {
			const crashEnv = await makeEnv(root, `crash-${kind.replaceAll(" ", "-")}`, provider, false);
			const parent = await makeParentSession(crashEnv);
			const inbox = new InboxStore(join(crashEnv.agentDir, "inbox.json"));
			const adapter = new RpcWorkerAdapter({ cliPath, isolateProcess: kind !== "unobservable" });
			let handle: WorkerHandle | undefined;
			const notices: Parameters<SupervisorDeps["sendNotice"]>[0][] = [];
			const warnings: string[] = [];
			const supervisor = new Supervisor({
				inbox,
				adapter: { launch: (spec, callbacks) => (handle = adapter.launch(spec, callbacks)) },
				createFork: (request) => createWorkerFork(forkDeps, request),
				catalog: { models: new Map([["quick", selected]]), capabilities: new Map(), longRunningReminderMinutes: 0 },
				sendNotice: (notice) => notices.push(notice),
				onStatusChange: () => undefined,
				notifyWarning: (warning) => warnings.push(warning),
				cleanupConfirmTimeoutMs: 300,
			});
			try {
				const from = provider.requests.length;
				const started = supervisor.start(
					[{ name: "Crash fixture", model: "quick", access: kind === "detached child" ? "inherit" : { read: ["**"] }, context: "fresh", task: kind === "detached child" ? "bash-gate" : "read-fixture crash-after-read" }],
					{
						cwd: crashEnv.cwd,
						agentDir: crashEnv.agentDir,
						sessionDir: crashEnv.sessionDir,
						parentSessionFile: parent.file,
						branch: parent.branch,
						toolCallId: "crash-fixture",
						projectTrusted: true,
						inheritedTools: kind === "detached child" ? [{ name: "bash", path: "builtin:bash", source: "builtin" }] : [],
					},
				);
				const { jobId } = started.jobs[0]!;
				let descendants: number[] = [];
				if (kind === "detached child") {
					await waitFor("worker Bash descendant exists", async () => {
						if (!handle?.pid) return false;
						descendants = await listDescendants(handle.pid);
						return descendants.length > 0 && (await findSleep45()).some((pid) => descendants.includes(pid));
					}, 15000);
				} else {
					await waitFor("second worker turn blocked on fixture provider", () => provider.requests.slice(from).some(
						(r) => r.text.includes("crash-after-read") && r.text.includes("alpha fixture"),
					), 15000);
				}
				const pid = handle?.pid;
				assert.ok(pid);
				process.kill(pid, "SIGKILL");
				await waitFor("crashed worker reaped by Node", () => !isAlive(pid), 5000);
				await waitFor("crash notice", () => notices.length > 0, 5000);
				check("real crash sends one failed notice", notices.length === 1 && notices[0]?.outcome === "failed");
				const result = await supervisor.result(jobId);
				check("real crash result is a failure, not an intermediate answer", result.outcome === "failed" && result.message.includes("SIGKILL"), JSON.stringify(result));
				if (kind === "unobservable") {
					await waitFor("prompt indeterminate diagnostic", () => warnings.some((w) => w.includes("stopped cleanup observation")), 3000);
					check("indeterminate cleanup retains slot", (await supervisor.status()).capacity.occupied === 1);
				} else {
					await waitFor("confirmed cleanup releases slot", async () => (await supervisor.status()).capacity.occupied === 0, 7000);
					check(`confirmed crash cleanup releases slot (${kind})`, await waitForPidsGone(descendants, 2000));
				}
				assert.deepEqual(await supervisor.result(jobId), result);
				assert.equal(notices.length, 1);
			} finally {
				await supervisor.shutdown();
				const pid = handle?.pid;
				if (pid && isAlive(pid)) {
					signalPid(pid, "SIGKILL");
					assert.ok(await waitForPidsGone([pid], 5000), "crash fixture worker still running");
				}
			}
		});
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		await provider.close().catch(() => undefined);
		if (process.env.PSS_KEEP) {
			console.log(`kept temp root: ${root}`);
		} else {
			await rm(root, { recursive: true, force: true });
		}
	}
	console.log(`\n${checks - failures}/${checks} checks passed`);
	if (failures > 0) process.exitCode = 1;
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
