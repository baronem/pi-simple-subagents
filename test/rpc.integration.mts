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
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { RpcClient, SessionManager, getPackageDir } from "@earendil-works/pi-coding-agent";
import { startFixtureProvider, type FixtureProvider } from "./fixtures/fixture-provider.mts";
import { createWorkerFork, type ForkDeps } from "../src/forks.ts";
import { InboxStore } from "../src/inbox.ts";
import { Supervisor, type SupervisorDeps } from "../src/supervisor.ts";
import { resolveWebToolsEntry } from "../src/web-tools.ts";
import { RpcWorkerAdapter, resolvePiCliPath, type WorkerHandle } from "../src/worker.ts";
import { isAlive, listDescendants, signalPid, waitForPidsGone } from "../src/process-tree.ts";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const extensionPath = join(repoRoot, "src", "index.ts");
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

const webToolsDirCandidates = [
	process.env.PI_WEB_TOOLS_DIR,
	join(repoRoot, "..", "pi-web-tools"),
].filter((p): p is string => Boolean(p));
const webToolsDir = webToolsDirCandidates.find((p) => existsSync(join(p, "package.json")));

async function makeEnv(root: string, name: string, provider: FixtureProvider, withWebPackage: boolean): Promise<Env> {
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
			...(withWebPackage && webToolsDir ? { packages: [webToolsDir] } : {}),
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
	return env;
}

async function writeSubagentSettings(env: Env, settings: unknown): Promise<void> {
	const path = join(env.agentDir, "pi-simple-subagents", "settings.json");
	if (settings === undefined) {
		await rm(path, { force: true });
	} else {
		await writeFile(path, JSON.stringify(settings), "utf8");
	}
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
	const webToolsEntry = await resolveWebToolsEntry({
		cwd: env.cwd,
		agentDir: env.agentDir,
		projectTrusted: true,
	});
	const adapter = new RpcWorkerAdapter({ cliPath, abortTimeoutMs: 150, settleGraceMs: 400, stopTimeoutMs: 800 });
	const requestsFrom = provider.requests.length;
	const handle = adapter.launch(
		{
			type: options.type,
			task: options.task,
			cwd: env.cwd,
			agentDir: env.agentDir,
			sessionDir: env.sessionDir,
			sessionFile: fork.sessionFile,
			webToolsEntry,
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
	options: { sessionId?: string; thinking?: string; noSession?: boolean; providerId?: string; modelId?: string; extraArgs?: string[]; envExtra?: Record<string, string> } = {},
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
			extensionPath,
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
	console.log(`fixture provider: 127.0.0.1:${provider.port}; web-tools: ${webToolsDir ?? "(absent)"}`);
	try {
		const env = await makeEnv(root, "main", provider, true);

		// ---- Direct adapter preset checks ----
		await scenario("direct scout preset", async () => {
			const from = provider.requests.length;
			const { outcome } = await directWorker(env, provider, { type: "scout", task: "echo-tools" });
			check("scout completes", outcome.kind === "completed", JSON.stringify(outcome));
			const tools = String(outcome.text ?? "").match(/TOOLS=([^\s]+)/)?.[1]?.split(",").sort() ?? [];
			check("scout tools exactly", JSON.stringify(tools) === JSON.stringify(["find", "grep", "ls", "read"]), tools.join(","));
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

		if (webToolsDir) {
			await scenario("direct research preset has web tools", async () => {
				const { outcome } = await directWorker(env, provider, { type: "research", task: "echo-tools" });
				const tools = String(outcome.text ?? "").match(/TOOLS=([^\s]+)/)?.[1]?.split(",").sort() ?? [];
				check(
					"research tools exactly",
					JSON.stringify(tools) === JSON.stringify(["find", "grep", "ls", "read", "webfetch", "websearch"]),
					tools.join(","),
				);
				const web = await directWorker(env, provider, { type: "research", task: "web-validation" });
				check("research web tools reach validation", web.outcome.kind === "completed" && String(web.outcome.text).startsWith("WEB:"), JSON.stringify(web.outcome));
			});

			await scenario("direct full preset: MCP direct + codemode MCP, ls excluded from codemode", async () => {
				const { outcome } = await directWorker(env, provider, { type: "full", task: "echo-tools" });
				const tools = String(outcome.text ?? "").match(/TOOLS=([^\s]+)/)?.[1]?.split(",").sort() ?? [];
				check(
					"full tools include codemode+mcp",
					tools.includes("codemode") && tools.includes("mcp__fixture__ping") && tools.includes("bash"),
					tools.join(","),
				);
				const mcp = await directWorker(env, provider, { type: "full", task: "call-mcp" });
				check("full direct MCP call works", String(mcp.outcome.text ?? "").includes("pong fixture"), JSON.stringify(mcp.outcome));
				const cm = await directWorker(env, provider, { type: "full", task: "codemode-mcp" });
				check("full codemode MCP call works", String(cm.outcome.text ?? "").includes("pong fixture"), JSON.stringify(cm.outcome));
				const ls = await directWorker(env, provider, { type: "full", task: "codemode-ls" });
				check(
					"full codemode cannot call excluded ls",
					ls.outcome.kind === "completed" && !String(ls.outcome.text).includes("Script completed"),
					JSON.stringify(ls.outcome),
				);
				const scoutCm = await directWorker(env, provider, { type: "scout", task: "codemode-mcp" });
				check("scout has no codemode/MCP path", !String(scoutCm.outcome.text ?? "").includes("pong fixture"), JSON.stringify(scoutCm.outcome));
			});
		} else {
			console.log("skip - web-dependent presets (pi-web-tools sibling not found)");
		}

		await scenario("direct inherit strips primary-only tools and launch batch", async () => {
			const { outcome } = await directWorker(env, provider, {
				type: "scout",
				task: "echo-tools",
				context: "inherit",
				plantToolCall: true,
			});
			const tools = String(outcome.text ?? "").match(/TOOLS=([^\s]+)/)?.[1]?.split(",").sort() ?? [];
			check("inherit tools are scout only", JSON.stringify(tools) === JSON.stringify(["find", "grep", "ls", "read"]), tools.join(","));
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
						type: "scout",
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
			const outcome = await Promise.race([handle.done, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 30000))]) as any;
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
						type: "full",
						task: "bash-gate",
						cwd: env.cwd,
						agentDir: env.agentDir,
						sessionDir: env.sessionDir,
						sessionFile: fork.sessionFile,
						webToolsEntry: await resolveWebToolsEntry({ cwd: env.cwd, agentDir: env.agentDir, projectTrusted: true }),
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
					new Promise((_, reject) => setTimeout(() => reject(new Error("forced done timeout")), 20000)),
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
		await scenario("primary delegate scout: notice, inbox, result, fork name, fallback model/thinking", async () => {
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
				check("notice is a custom_message in primary history", sessionText.includes("Background subagent"));
				check("result text reached primary", sessionText.includes("TOOLS=read,grep,find,ls") || sessionText.includes("TOOLS="));
				check("fallback uses primary model+thinking", String(record.message).includes("MODEL=fixture-model") && String(record.message).includes("EFFORT=minimal"), String(record.message));
				const listed = await SessionManager.list(env.cwd, env.sessionDir);
				const forkInfo = listed.find((s) => s.name === "SUBAGENT: Fixture scout");
				check("worker fork named and parent-linked", Boolean(forkInfo && forkInfo.parentSessionPath === sessionFile), JSON.stringify(forkInfo ?? null));
				void jobId;
			} finally {
				await client.stop().catch(() => undefined);
			}
		});

		await scenario("primary configured model-only uses Pi default thinking for that model", async () => {
			await writeSubagentSettings(env, { types: { scout: { model: "fixture/fixture-alt" } } });
			const { client, sessionId } = await launchPrimary(env, { sessionId: "p2", thinking: "minimal" });
			try {
				await client.prompt("delegate-primary type=scout context=fresh task=echo-tools");
				const { record } = await waitForInboxRecord(env, sessionId);
				check(
					"model-only alt + per-model default thinking low",
					String(record.message).includes("MODEL=fixture-alt") && String(record.message).includes("EFFORT=low"),
					String(record.message),
				);
			} finally {
				await client.stop().catch(() => undefined);
			}
		});

		await scenario("primary configured model+thinking reaches the request", async () => {
			await writeSubagentSettings(env, { types: { scout: { model: "fixture/fixture-alt", thinking: "xhigh" } } });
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

		await scenario("primary thinking-alone config is ignored (primary thinking wins)", async () => {
			await writeSubagentSettings(env, { types: { scout: { thinking: "minimal" } } });
			const { client, sessionId } = await launchPrimary(env, { sessionId: "p4", thinking: "high" });
			try {
				await client.prompt("delegate-primary type=scout context=fresh task=echo-tools");
				const { record } = await waitForInboxRecord(env, sessionId);
				check("thinking alone ignored", String(record.message).includes("EFFORT=high"), String(record.message));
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

		await scenario("primary capacity: fourth start is at_capacity (via fixture machine)", async () => {
			await writeSubagentSettings(env, undefined);
			const { client, sessionId, sessionFile } = await launchPrimary(env, { sessionId: "p8", thinking: "low" });
			try {
				await client.prompt("delegate-primary type=scout context=fresh task=bash-gate then=capacity");
				await waitFor("capacity result", async () => (await readFile(sessionFile, "utf8").catch(() => "")).includes("PRIMARY_CAPACITY"));
				const text = await readFile(sessionFile, "utf8");
				check("fourth start at_capacity payload", text.includes("at_capacity"), "");
				// Cleanup: stopping the primary must cancel the three running bash-gate workers.
				await client.stop().catch(() => undefined);
				await waitFor("capacity workers cancelled in inbox", async () => {
					try {
						const data = await readJson(inboxPath(env, sessionId));
						return Object.values<any>(data).filter((r) => r.outcome === "cancelled").length >= 3;
					} catch {
						return false;
					}
				}, 30000);
				check("quit/stop cancelled capacity workers and saved records", true);
				check("capacity workers descendants gone", (await findSleep45()).length === 0, JSON.stringify(await findSleep45()));
			} catch (error) {
				await client.stop().catch(() => undefined);
				throw error;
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
				check("no notice in destination session", !texts.includes("Background subagent"));
				check("switch left no sleep 45", (await findSleep45()).length === 0);
				// Passive reopen: switching back must not replay the notice.
				await client.switchSession(sessionFile);
				const reopened = await client.getMessages();
				check("reopen does not replay notice", !JSON.stringify(reopened).includes("Background subagent"));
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
				check("no notice in destination", !JSON.stringify(messages).includes("Background subagent"));
				await client.switchSession(sessionFile);
				const reopened = await client.getMessages();
				check("reopen replays no notice", !JSON.stringify(reopened).includes("Background subagent"));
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

		await scenario("configured extension-only model falls back to primary model+thinking in worker", async () => {
			await writeSubagentSettings(env, { types: { scout: { model: "extfixture/ext-model", thinking: "low" } } });
			const extPath = await writeExtProviderExtension(env, provider);
			const from = provider.requests.length;
			const { client, sessionId } = await launchPrimary(env, {
				sessionId: "p11",
				thinking: "minimal",
				extraArgs: ["-e", extPath],
			});
			try {
				await client.prompt("delegate-primary type=scout context=fresh task=echo-tools");
				const { record } = await waitForInboxRecord(env, sessionId);
				check(
					"fallback uses primary model+thinking",
					record.outcome === "completed" &&
						String(record.message).includes("MODEL=fixture-model") &&
						String(record.message).includes("EFFORT=minimal"),
					JSON.stringify(record),
				);
				const workerReqs = workerRequestsSince(provider, from).filter((r) => r.text.includes("Delegated task:"));
				check("fallback sent exactly one task", workerReqs.length === 1, `${workerReqs.length}`);
				check(
					"fallback worker tools unchanged",
					workerReqs.length === 1 &&
						JSON.stringify([...workerReqs[0]!.tools].sort()) === JSON.stringify(["find", "grep", "ls", "read"]),
					workerReqs[0]?.tools.join(",") ?? "none",
				);
			} finally {
				await client.stop().catch(() => undefined);
			}
		});

		await scenario("configured and primary models both unavailable in worker: one failed outcome", async () => {
			await writeSubagentSettings(env, { types: { scout: { model: "extfixture/ext-model", thinking: "low" } } });
			const extPath = await writeExtProviderExtension(env, provider);
			const { client, sessionId } = await launchPrimary(env, {
				sessionId: "p12",
				thinking: "minimal",
				extraArgs: ["-e", extPath],
			});
			// Switch after startup: CLI --model resolves extension providers before
			// registration flush and yields a baseUrl-less model Pi cannot call.
			await client.setModel("extfixture", "ext-alt");
			try {
				await client.prompt("delegate-primary type=scout context=fresh task=echo-tools");
				const { record } = await waitForInboxRecord(env, sessionId);
				const data = await readJson(inboxPath(env, sessionId));
				check("exactly one terminal record", Object.keys(data).length === 1, JSON.stringify(Object.keys(data)));
				check(
					"failed fallback names both models",
					record.outcome === "failed" &&
						String(record.message).includes("extfixture/ext-model") &&
						String(record.message).includes("extfixture/ext-alt"),
					String(record.message),
				);
			} finally {
				await client.stop().catch(() => undefined);
			}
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

		await scenario("missing pi-web-tools for research is a failed inbox outcome, no substitute", async () => {
			const env2 = await makeEnv(root, "noweb", provider, false);
			await writeSubagentSettings(env2, undefined);
			const { client, sessionId } = await launchPrimary(env2, { sessionId: "p10", thinking: "low" });
			try {
				await client.prompt("delegate-primary type=research context=fresh task=echo-tools");
				const { record } = await waitForInboxRecord(env2, sessionId);
				check(
					"research without web-tools fails in inbox",
					record.outcome === "failed" && String(record.message).includes("pi-web-tools"),
					JSON.stringify(record),
				);
			} finally {
				await client.stop().catch(() => undefined);
			}
		});

		// The suite exits explicitly below: this fixture leaves a cleanup
		// observation pending on purpose, but no worker or tool process alive.
		await scenario("real RPC worker exits after an intermediate turn", async () => {
			const crashEnv = await makeEnv(root, "crash", provider, false);
			const parent = await makeParentSession(crashEnv);
			const inbox = new InboxStore(join(crashEnv.agentDir, "inbox.json"));
			const adapter = new RpcWorkerAdapter({ cliPath });
			let handle: WorkerHandle | undefined;
			const notices: Parameters<SupervisorDeps["sendNotice"]>[0][] = [];
			const warnings: string[] = [];
			const supervisor = new Supervisor({
				inbox,
				adapter: { launch: (spec, callbacks) => (handle = adapter.launch(spec, callbacks)) },
				createFork: (request) => createWorkerFork(forkDeps, request),
				resolveWebToolsEntry: async () => undefined,
				sendNotice: (notice) => notices.push(notice),
				onStatusChange: () => undefined,
				notifyWarning: (warning) => warnings.push(warning),
				cleanupConfirmTimeoutMs: 300,
			});
			try {
				const { jobId } = supervisor.start(
					{ action: "start", name: "Crash fixture", type: "scout", context: "fresh", task: "read-fixture crash-after-read" },
					{
						cwd: crashEnv.cwd,
						agentDir: crashEnv.agentDir,
						sessionDir: crashEnv.sessionDir,
						parentSessionFile: parent.file,
						branch: parent.branch,
						toolCallId: "crash-fixture",
						projectTrusted: true,
						primaryModel: { provider: "fixture", id: "fixture-model", thinking: "low" },
						modelExists: () => true,
						defaultThinkingFor: () => "low",
					},
				);
				await waitFor("second worker turn blocked on fixture provider", () => provider.requests.some(
					(r) => r.text.includes("crash-after-read") && r.text.includes("alpha fixture"),
				), 15000);
				const pid = handle?.pid;
				assert.ok(pid);
				process.kill(pid, "SIGKILL");
				await waitFor("crashed worker reaped by Node", () => !isAlive(pid), 5000);
				await waitFor("crash notice", () => notices.length > 0, 5000);
				check("real crash sends one failed notice", notices.length === 1 && notices[0]?.outcome === "failed");
				const result = await supervisor.result(jobId);
				check("real crash result is a failure, not an intermediate answer", result.outcome === "failed" && result.message.includes("SIGKILL"), JSON.stringify(result));
				await supervisor.shutdown();
				const status = await supervisor.status();
				check("real crash cleanup stays unconfirmed and holds its slot", status.capacity.occupied === 1 &&
					status.active[0]?.activity.phase === "stopping" && warnings.some((w) => w.includes("could not be confirmed stopped")));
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
}).finally(() => {
	// The esbuild service or the intentionally unconfirmed crash reap can
	// keep the loop alive after the suite and its fixture cleanup finish.
	setTimeout(() => process.exit(process.exitCode ?? 0), 50);
});
