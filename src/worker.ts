import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { workerPrompt } from "./file-scope.ts";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { RpcClient, getPackageDir, type JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ActivityPhase } from "./types.ts";
import { type WorkerCliSpec } from "./worker-loadout.ts";
import {
	MANIFEST_ENV,
	extensionReportPath,
	validateExtensionReport,
	type ExtensionStartupReport,
	type WorkerManifest,
	type WorkerStartupManifest,
} from "./worker-manifest.mjs";

export type { ExtensionStartupReport, WorkerManifest, WorkerStartupManifest };
import {
	identityStale,
	isRunning,
	listDescendantsStrict,
	listOwnedProcesses,
	readProcStat,
	procIdentity,
	signalPid,
	waitForPidsGone,
} from "./process-tree.ts";

export interface WorkerLaunchSpec extends WorkerCliSpec {
	provider: string;
	modelId: string;
	task: string;
}

export interface WorkerActivityUpdate {
	phase: ActivityPhase;
	tool?: string;
}

export interface WorkerCallbacks {
	onActivity(update: WorkerActivityUpdate): void;
	onCleanupIndeterminate?(message: string): void;
	/** A dispatched run ended unexpectedly; only `done` confirms cleanup. */
	onUnexpectedExit?(outcome: { kind: "failed"; message: string }): void;
}

export type WorkerOutcome =
	| { kind: "completed"; text: string }
	| { kind: "failed"; message: string }
	| { kind: "cancelled"; message: string };

export type ExtensionReportRead =
	| { status: "ok"; report: ExtensionStartupReport }
	| { status: "missing" }
	| { status: "invalid"; error: string };

export const WORKER_TARGET_ENV = "PI_SIMPLE_SUBAGENTS_TARGET";

export const CANCELLED_MESSAGE = "The worker was cancelled before it finished.";

function cancelledOutcome(): WorkerOutcome {
	return { kind: "cancelled", message: CANCELLED_MESSAGE };
}

export interface WorkerHandle {
	/**
	 * Resolves exactly once, and only after the child (and tracked descendants)
	 * are confirmed stopped. While cleanup is unconfirmed this stays pending,
	 * so callers must not treat it as proof of exit until it resolves.
	 */
	readonly done: Promise<WorkerOutcome>;
	/** OS pid of the Pi worker process, once spawned. */
	readonly pid: number | undefined;
	/** Request cancellation: RPC abort first, then bounded forced tree cleanup. Idempotent. */
	cancel(): Promise<void>;
}

export interface WorkerAdapter {
	launch(spec: WorkerLaunchSpec, callbacks: WorkerCallbacks): WorkerHandle;
}

export interface RpcWorkerOptions {
	/** Test seam for platforms without an isolated process session. */
	isolateProcess?: boolean;
	/** Test seam overriding the hosting Pi SDK package root entry. */
	sdkEntry?: string;
	/** Test seam overriding the project-owned SDK worker entry. */
	workerEntry?: string;
	abortTimeoutMs?: number;
	settleGraceMs?: number;
	stopTimeoutMs?: number;
	/** Poll interval while re-observing an unconfirmed cleanup. */
	pollMs?: number;
}

interface AssistantSnapshot {
	text: string;
	stopReason?: string;
	errorMessage?: string;
}

export function assistantText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => (part as { type?: string })?.type === "text")
		.map((part) => String((part as { text?: unknown }).text ?? ""))
		.join("");
}

export function classifyWorkerResult(input: {
	cancelRequested: boolean;
	settledAborted: boolean;
	lastAssistant?: AssistantSnapshot;
}): WorkerOutcome {
	if (input.cancelRequested) {
		return cancelledOutcome();
	}
	const last = input.lastAssistant;
	if (input.settledAborted || last?.stopReason === "aborted") {
		return { kind: "failed", message: "The worker was aborted unexpectedly before it finished." };
	}
	if (last?.stopReason === "error") {
		const detail = last.errorMessage?.trim() || last.text.trim();
		return {
			kind: "failed",
			message: detail ? `The worker failed: ${detail}` : "The worker failed with a provider error.",
		};
	}
	const text = last?.text.trim() ?? "";
	if (!text) {
		return { kind: "failed", message: "The worker finished without producing a final answer." };
	}
	return { kind: "completed", text: last!.text };
}

/** Candidate Pi CLI entry points, in preference order. */
export function resolvePiCliPath(
	packageDir: string | undefined,
	argv1: string | undefined,
	exists: (path: string) => boolean = existsSync,
): string | undefined {
	const candidates: string[] = [];
	if (packageDir) {
		candidates.push(join(packageDir, "dist", "cli.js"), join(packageDir, "dist", "bundle", "cli.js"));
	}
	if (argv1 && /(^|\/)pi$|cli\.js$|pi-coding-agent/.test(argv1)) candidates.push(argv1);
	return candidates.find((candidate) => exists(candidate));
}

function pickRootEntry(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	for (const condition of ["import", "node", "default"]) {
		if (!(condition in record)) continue;
		const picked = pickRootEntry(record[condition]);
		if (picked) return picked;
	}
	return undefined;
}

/** Resolve the root import export of the Pi installation hosting this module. */
export function resolvePiSdkEntry(
	packageDir: string | undefined,
	exists: (path: string) => boolean = existsSync,
): string | undefined {
	if (!packageDir) return undefined;
	const packageJsonPath = join(packageDir, "package.json");
	if (!exists(packageJsonPath)) return undefined;
	let manifest: unknown;
	try {
		manifest = JSON.parse(readFileSync(packageJsonPath, "utf8"));
	} catch {
		return undefined;
	}
	if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return undefined;
	const record = manifest as Record<string, unknown>;
	let target: string | undefined;
	const exportsField = record.exports;
	if (typeof exportsField === "string") {
		target = exportsField;
	} else if (exportsField && typeof exportsField === "object" && !Array.isArray(exportsField)) {
		const exportsRecord = exportsField as Record<string, unknown>;
		target = "." in exportsRecord ? pickRootEntry(exportsRecord["."]) : pickRootEntry(exportsRecord);
	}
	if (!target) {
		target = typeof record.module === "string" ? record.module : typeof record.main === "string" ? record.main : undefined;
	}
	if (!target) return undefined;
	const candidate = isAbsolute(target) ? target : resolve(packageDir, target);
	return exists(candidate) ? candidate : undefined;
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Validate and normalize the SDK worker's extension startup report. */
export function parseExtensionStartupReport(text: string, token: string): ExtensionReportRead {
	if (!token) return { status: "invalid", error: "Missing readiness token." };
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return { status: "invalid", error: `Malformed extension startup report: ${error instanceof Error ? error.message : String(error)}` };
	}
	let validated: ExtensionStartupReport;
	try {
		validated = validateExtensionReport(raw, token);
	} catch (error) {
		return { status: "invalid", error: error instanceof Error ? error.message : String(error) };
	}
	if (validated.kind === "success") return { status: "ok", report: { token, kind: "success" } };
	if (validated.kind === "load_failure") {
		if (!validated.message.trim()) return { status: "invalid", error: "Extension load failure report is missing a message." };
		return { status: "ok", report: { token, kind: "load_failure", message: validated.message } };
	}
	if (!validated.conflicts.every(({ name, entries }) => name.trim() && entries.every((entry) => entry.trim()))) {
		return { status: "invalid", error: "Extension collision report contains blank names or entries." };
	}
	const conflicts = validated.conflicts.map(({ name, entries }) => ({
		name,
		entries: [...new Set(entries)].sort(compareStrings),
	}));
	conflicts.sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.entries.join("\0"), b.entries.join("\0")));
	return { status: "ok", report: { token, kind: "collision", conflicts } };
}

export function readExtensionStartupReport(marker: string, token: string): ExtensionReportRead {
	let text: string;
	try {
		text = readFileSync(extensionReportPath(marker), "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") return { status: "missing" };
		return { status: "invalid", error: `Could not read extension startup report: ${error instanceof Error ? error.message : String(error)}` };
	}
	return parseExtensionStartupReport(text, token);
}

export function formatExtensionStartupFailure(
	report: Exclude<ExtensionStartupReport, { kind: "success" }>,
	modelRef: string,
): string {
	const prefix = `Worker failed to start (model ${modelRef}): `;
	if (report.kind === "load_failure") return `${prefix}${report.message}`;
	const conflicts = report.conflicts
		.map(({ name, entries }) => `tool "${name}" is registered by ${entries.join(", ")}`)
		.join("; ");
	return `${prefix}extension tool collision: ${conflicts}.`;
}

/** Build the flattened launch manifest read by the guard, verifier, and SDK worker. */
export function createWorkerManifest(
	spec: WorkerCliSpec & { provider: string; modelId: string },
	marker: string,
	token: string,
	sdkEntry: string,
): WorkerStartupManifest {
	return {
		...spec.loadout,
		cwd: spec.cwd,
		agentDir: spec.agentDir,
		...(spec.sessionDir !== undefined && { sessionDir: spec.sessionDir }),
		sessionFile: spec.sessionFile,
		projectTrusted: spec.projectTrusted,
		sdkEntry,
		marker,
		token,
		expected: { provider: spec.provider, modelId: spec.modelId, thinking: spec.thinking },
	};
}

function stderrExcerpt(client: RpcClient, fallback: string): string {
	const stderr = client.getStderr().trim();
	if (!stderr) return fallback;
	const tail = stderr.split("\n").filter((line) => line.trim() !== "").slice(-6).join(" ");
	return tail.length > 600 ? tail.slice(-600) : tail;
}

const WORKER_DEBUG = process.env.PI_SIMPLE_SUBAGENTS_DEBUG === "1";
function dbg(message: string): void {
	if (WORKER_DEBUG) console.error(`[worker ${new Date().toISOString()}] ${message}`);
}

function raceTimeout(promise: Promise<unknown>, ms: number): Promise<unknown> {
	return Promise.race([
		promise.then(
			(value) => value,
			() => undefined,
		),
		new Promise((resolve) => setTimeout(() => resolve(undefined), ms)),
	]);
}

/**
 * One RPC worker child. Owns the RpcClient and the child process:
 * subscribes to events before prompting, waits for `agent_settled`
 * (prompt acknowledgment is not completion), classifies the authoritative
 * final assistant message, and reaps the child. Startup/shutdown are
 * serialized, with cancellation requests remembered across startup,
 * because concurrent RpcClient.start()/stop() calls race.
 */
class RpcWorkerHandle implements WorkerHandle {
	readonly done: Promise<WorkerOutcome>;
	private readonly client: RpcClient;
	private readonly spec: WorkerLaunchSpec;
	private readonly callbacks: WorkerCallbacks;
	private readonly options: Required<Omit<RpcWorkerOptions, "sdkEntry" | "workerEntry">>;
	private readonly workerEntry: string;
	private readonly sdkEntry: string | undefined;

	private resolveDone!: (outcome: WorkerOutcome) => void;
	private doneResolved = false;
	private resolveStartSettled!: () => void;
	private readonly startSettled: Promise<void>;
	private resolveSettledOrExit!: () => void;
	private readonly settledOrExit: Promise<void>;
	private resolveExit!: (info: { code: number | null; signal: string | null }) => void;
	private readonly exitPromise: Promise<{ code: number | null; signal: string | null }>;
	private childPid: number | undefined;
	private childExited = false;
	private unexpectedExit: { kind: "failed"; message: string } | undefined;
	private promptDispatched = false;
	private cancelRequested = false;
	private settledAborted = false;
	private lastAssistant: AssistantSnapshot | undefined;
	private readonly runningTools = new Map<string, string>();
	private reapPromise: Promise<boolean> | undefined;
	private gracefulStopTried = false;
	private settledObserved = false;
	private skipClientStop = false;
	private snapshotSucceeded = false;
	private ownedSession = false;
	private cleanupIndeterminate = false;
	private readonly trackedDescendants = new Set<number>();
	private readonly pidIdentities = new Map<number, string>();
	private opChain: Promise<unknown> = Promise.resolve();
	private readonly scopeReady: { dir: string; marker: string; token: string };

	constructor(spec: WorkerLaunchSpec, callbacks: WorkerCallbacks, options: RpcWorkerOptions) {
		this.spec = spec;
		this.callbacks = callbacks;
		this.options = {
			isolateProcess: options.isolateProcess ?? true,
			abortTimeoutMs: options.abortTimeoutMs ?? 1000,
			settleGraceMs: options.settleGraceMs ?? 2000,
			stopTimeoutMs: options.stopTimeoutMs ?? 1500,
			pollMs: options.pollMs ?? 200,
		};
		this.workerEntry = options.workerEntry ?? fileURLToPath(new URL("./worker-sdk.mjs", import.meta.url));
		this.sdkEntry = options.sdkEntry ?? resolvePiSdkEntry(safePackageDir());
		this.done = new Promise<WorkerOutcome>((resolve) => {
			this.resolveDone = resolve;
		});
		// Unconfirmed cleanup leaves `done` pending, not rejected.
		this.done.catch(() => undefined);
		this.startSettled = new Promise<void>((resolve) => {
			this.resolveStartSettled = resolve;
		});
		this.settledOrExit = new Promise<void>((resolve) => {
			this.resolveSettledOrExit = resolve;
		});
		this.exitPromise = new Promise((resolve) => {
			this.resolveExit = resolve;
		});

		const dir = mkdtempSync(join(tmpdir(), "pss-worker-"));
		this.scopeReady = { dir, marker: join(dir, "ready"), token: randomUUID() };
		const manifest = createWorkerManifest(spec, this.scopeReady.marker, this.scopeReady.token, this.sdkEntry ?? "");
		const launcher = this.options.isolateProcess
			? fileURLToPath(new URL("./worker-launch.cjs", import.meta.url))
			: this.workerEntry;
		this.client = new RpcClient({
			cliPath: launcher, cwd: spec.cwd, provider: spec.provider, model: spec.modelId,
			env: {
				...(this.options.isolateProcess && { [WORKER_TARGET_ENV]: this.workerEntry }),
				PI_SIMPLE_SUBAGENTS_OWNER: this.scopeReady.token,
				PI_CODING_AGENT_DIR: spec.agentDir,
				PI_OFFLINE: "1",
				PI_SKIP_VERSION_CHECK: "1",
				[MANIFEST_ENV]: JSON.stringify(manifest),
			},
		});
		this.client.onEvent((event) => this.handleEvent(event));
		void this.run();
	}

	get pid(): number | undefined {
		return this.childPid;
	}

	private finish(outcome: WorkerOutcome): void {
		if (this.doneResolved || this.cleanupIndeterminate) return;
		this.doneResolved = true;
		this.resolveDone(this.unexpectedExit ?? outcome);
	}

	private enqueueOp<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.opChain.then(operation, operation);
		this.opChain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	private handleEvent(event: JsonAgentSessionEvent): void {
		try {
			switch (event.type) {
				case "agent_start":
				case "turn_start":
					this.callbacks.onActivity({ phase: "responding" });
					break;
				case "message_start":
					if ((event.message as { role?: string }).role === "assistant") {
						this.callbacks.onActivity({ phase: "responding" });
					}
					break;
				case "message_end": {
					const message = event.message as { role?: string };
					if (message.role === "assistant") {
						const snapshot = message as unknown as AssistantSnapshot & {
							stopReason?: string;
							errorMessage?: string;
						};
						this.lastAssistant = {
							text: assistantText(message),
							stopReason: snapshot.stopReason,
							errorMessage: snapshot.errorMessage,
						};
					}
					break;
				}
				case "tool_execution_start":
					this.runningTools.set(event.toolCallId, event.toolName);
					this.callbacks.onActivity({ phase: "tool", tool: event.toolName });
					break;
				case "tool_execution_end": {
					this.runningTools.delete(event.toolCallId);
					if (this.runningTools.size > 0) {
						const remaining = [...this.runningTools.values()];
						this.callbacks.onActivity({ phase: "tool", tool: remaining[remaining.length - 1] });
					} else {
						this.callbacks.onActivity({ phase: "responding" });
					}
					break;
				}
				case "auto_retry_start":
				case "compaction_start":
				case "summarization_retry_scheduled":
					this.callbacks.onActivity({ phase: "waiting" });
					break;
				case "agent_settled":
					this.settledObserved = true;
					this.settledAborted = event.aborted;
					this.resolveSettledOrExit();
					break;
				default:
					break;
			}
		} catch {
			/* activity reporting must never break the run */
		}
	}

	private watchChildProcess(): void {
		const proc = (this.client as unknown as { process?: ChildProcess | null }).process;
		if (!proc) return;
		this.childPid = proc.pid;
		if (proc.pid) {
			const identity = procIdentity(proc.pid);
			if (identity) this.pidIdentities.set(proc.pid, identity);
			const stat = readProcStat(proc.pid);
			if (stat?.session === proc.pid && stat.starttime === identity) this.ownedSession = true;
		}
		if (proc.exitCode !== null || proc.signalCode !== null) {
			this.observeExit(proc.exitCode, proc.signalCode);
			return;
		}
		proc.once("exit", (code, signal) => this.observeExit(code, signal));
	}

	private observeExit(code: number | null, signal: string | null): void {
		this.childExited = true;
		this.resolveExit({ code, signal });
		this.resolveSettledOrExit();
		// A message_end can be an intermediate turn. Only agent_settled
		// makes the assistant snapshot authoritative. This also catches exits
		// before the prompt RPC is acknowledged.
		if (!this.promptDispatched || this.settledObserved || this.cancelRequested || this.gracefulStopTried) return;
		const reason = signal ?? `exit code ${code}`;
		this.unexpectedExit = {
			kind: "failed",
			message: `The worker exited unexpectedly (${reason}) before finishing. Inspect its saved session fork for partial work. Its slot remains occupied until cleanup is confirmed.`,
		};
		try {
			this.callbacks.onUnexpectedExit?.(this.unexpectedExit);
		} catch {
			/* publication must not interrupt cleanup */
		}
	}

	private startupFailure(message: string): WorkerOutcome {
		return this.cancelRequested ? cancelledOutcome() : { kind: "failed", message };
	}

	private extensionFailureOutcome(read?: ExtensionReportRead): WorkerOutcome | undefined {
		const reportRead = read ?? readExtensionStartupReport(this.scopeReady.marker, this.scopeReady.token);
		if (reportRead.status !== "ok" || reportRead.report.kind === "success") return undefined;
		return this.startupFailure(formatExtensionStartupFailure(reportRead.report, `${this.spec.provider}/${this.spec.modelId}`));
	}

	private async run(): Promise<void> {
		try {
			if (!this.workerEntry || !existsSync(this.workerEntry)) {
				this.resolveStartSettled();
				await this.reap();
				this.finish(this.startupFailure("Worker failed to start: could not locate the worker SDK entry point."));
				return;
			}
			if (!this.sdkEntry || !existsSync(this.sdkEntry)) {
				this.resolveStartSettled();
				await this.reap();
				this.finish(this.startupFailure("Worker failed to start: could not locate the installed Pi SDK entry point."));
				return;
			}
			try {
				const started = this.client.start();
				this.watchChildProcess();
				await started;
			} catch (error) {
				this.resolveStartSettled();
				await this.reap();
				const reportOutcome = this.extensionFailureOutcome();
				const detail = stderrExcerpt(this.client, error instanceof Error ? error.message : String(error));
				this.finish(reportOutcome ?? this.startupFailure(`Worker failed to start (model ${this.spec.provider}/${this.spec.modelId}): ${detail}`));
				return;
			}
			this.watchChildProcess();
			this.resolveStartSettled();

			if (this.cancelRequested) {
				await this.reap();
				this.finish(cancelledOutcome());
				return;
			}

			let active: string[];
			let missing: string[];
			let extensionReport: ExtensionReportRead | undefined;
			try {
				const state = await this.client.getState();
				this.checkOwnership();
				const expected = `${this.spec.provider}/${this.spec.modelId}`;
				const actual = state.model ? `${state.model.provider}/${state.model.id}` : undefined;
				if (actual !== expected || state.thinkingLevel !== this.spec.thinking) throw new Error(`Expected ${expected} at ${this.spec.thinking}; Pi selected ${actual ?? "no model"} at ${state.thinkingLevel}.`);
				extensionReport = readExtensionStartupReport(this.scopeReady.marker, this.scopeReady.token);
				if (extensionReport.status === "missing") throw new Error("Missing extension startup report.");
				if (extensionReport.status === "invalid") throw new Error(`Invalid extension startup report: ${extensionReport.error}`);
				if (extensionReport.report.kind !== "success") throw new Error(formatExtensionStartupFailure(extensionReport.report, expected));
				const access = this.spec.loadout.access === "inherit" ? "inherit" : "explicit";
				const ready = JSON.parse(readFileSync(this.scopeReady.marker, "utf8"));
				if (ready?.token !== this.scopeReady.token || ready.access !== access) throw new Error("Invalid worker readiness marker.");
				if (ready.error) throw new Error(String(ready.error));
				const desired = Object.keys(this.spec.loadout.sources);
				if (!Array.isArray(ready.active) || !Array.isArray(ready.missing) ||
					ready.active.some((name: unknown) => typeof name !== "string" || !desired.includes(name)) ||
					ready.missing.some((name: unknown) => typeof name !== "string") ||
					new Set(ready.active).size !== ready.active.length ||
					(access === "explicit" && (ready.active.length !== desired.length || ready.missing.length))) throw new Error("Invalid worker tool readiness report.");
				active = ready.active;
				missing = ready.missing;
			} catch (error) {
				await this.reap();
				const message = error instanceof Error ? error.message : String(error);
				const diagnostic = `Worker failed startup verification (${this.spec.provider}/${this.spec.modelId}): ${message}. ${stderrExcerpt(this.client, "")}`;
				const reportOutcome = this.extensionFailureOutcome(extensionReport);
				this.finish(reportOutcome ?? this.startupFailure(diagnostic));
				return;
			}

			if (this.cancelRequested || this.childExited) {
				await this.reap();
				this.finish(this.startupFailure("The worker exited before it could be given its task."));
				return;
			}

			let disposition: string;
			this.promptDispatched = true;
			try {
				// Plain-text framing keeps slash commands / prompt templates in the task literal.
				disposition = await this.client.prompt(workerPrompt(this.spec.task, this.spec.loadout.access === "inherit" ? undefined : this.spec.loadout.access, active, missing));
			} catch (error) {
				await this.reap();
				this.finish(this.startupFailure(
					`Worker failed to start: ${stderrExcerpt(this.client, error instanceof Error ? error.message : String(error))}`,
				));
				return;
			}
			if (disposition === "handled") {
				await this.reap();
				this.finish({
					kind: "failed",
					message: "The worker prompt was handled without starting a run, so no task was executed.",
				});
				return;
			}

			await this.settledOrExit;

			const violation = this.readSelectionViolation();
			const outcome = violation
				? { kind: "failed" as const, message: `Worker model selection violation: ${violation}` }
				: classifyWorkerResult({
					cancelRequested: this.cancelRequested,
					settledAborted: this.settledAborted,
					lastAssistant: this.lastAssistant,
				});
			await this.reap();
			this.finish(outcome);
		} catch (error) {
			try {
				await this.reap();
			} catch {
				/* best effort */
			}
			this.finish(this.startupFailure(`The worker failed: ${error instanceof Error ? error.message : String(error)}`));
		} finally {
			if (this.scopeReady) {
				try { rmSync(this.scopeReady.dir, { recursive: true, force: true }); } catch { /* best effort */ }
			}
		}
	}

	cancel(): Promise<void> {
		this.cancelRequested = true;
		try {
			this.callbacks.onActivity({ phase: "stopping" });
		} catch {
			/* ignore */
		}
		return this.enqueueOp(async () => {
			if (this.doneResolved) return;
			await this.startSettled;
			if (this.doneResolved || this.childExited) {
				await this.reap();
				return;
			}
			dbg(`cancel op pid=${this.childPid}: promptDispatched=${this.promptDispatched} childExited=${this.childExited}`);
			if (this.promptDispatched) {
				// Graceful abort first. Only wait for settle when the abort was acknowledged:
				// an unresponsive worker (e.g. stopped) will never settle, so reaping
				// immediately is both faster and equivalent.
				let abortAcked = false;
				await raceTimeout(
					this.client.abort().then(
						() => {
							abortAcked = true;
						},
						() => {
							abortAcked = true;
						},
					),
					this.options.abortTimeoutMs,
				);
				if (abortAcked) {
					await raceTimeout(this.settledOrExit, this.options.settleGraceMs);
				}
				if (!this.settledObserved && !this.childExited) this.skipClientStop = true;
				dbg(`cancel op: abortAcked=${abortAcked}, reaping`);
			} else {
				// The run loop observes the flag before prompting; give it a brief chance,
				// then reap below if it is stuck in startup RPC calls.
				await raceTimeout(this.settledOrExit, this.options.abortTimeoutMs);
				if (!this.settledObserved && !this.childExited) this.skipClientStop = true;
			}
			await this.reap();
		}).then(
			() => undefined,
			() => undefined,
		);
	}

	/** The promise settles when observation ends, even when `done` must remain pending. */
	private reap(): Promise<boolean> {
		return this.reapPromise ??= this.driveReap();
	}

	private readSelectionViolation(): string | undefined {
		try {
			const text = readFileSync(`${this.scopeReady.marker}.violation`, "utf8").trim();
			return text || undefined;
		} catch {
			return undefined;
		}
	}

	private checkOwnership(): void {
		const pid = this.childPid;
		if (!pid || this.childExited) return;
		const stat = readProcStat(pid);
		if (stat?.session === pid && stat.starttime === this.pidIdentities.get(pid)) this.ownedSession = true;
	}

	private async driveReap(): Promise<boolean> {
		for (let attempt = 0; attempt < 3; attempt++) {
			const result = await this.reapAttempt().catch(() => "retry" as const);
			if (result === "confirmed") return true;
			if (result === "indeterminate") break;
			if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, this.options.pollMs));
		}
		this.cleanupIndeterminate = true;
		const message = `Worker cleanup could not be confirmed (PID ${this.childPid ?? "unknown"}); stopped cleanup observation and kept its slot occupied.`;
		try { this.callbacks.onCleanupIndeterminate?.(message); } catch { /* diagnostic only */ }
		return false;
	}

	private scanOwned(pid: number): boolean {
		if (identityStale(pid, this.pidIdentities.get(pid))) return false;
		// Match the root's session only while that same process is still alive;
		// after it exits, the inherited ownership marker still finds detached
		// descendants without risking a reused session id.
		const session = this.rootRunning(pid) && this.ownedSession ? pid : undefined;
		const owned = listOwnedProcesses(session, this.scopeReady.token);
		if (!owned || identityStale(pid, this.pidIdentities.get(pid))) return false;
		for (const [child, identity] of owned) {
			if (child === pid) continue;
			this.trackedDescendants.add(child);
			this.pidIdentities.set(child, identity);
		}
		return true;
	}

	private pidNow(): number | undefined {
		if (!this.childPid) this.watchChildProcess();
		return this.childPid;
	}

	private trackDescendant(pid: number): void {
		this.trackedDescendants.add(pid);
		if (!this.pidIdentities.has(pid)) {
			const identity = procIdentity(pid);
			if (identity) this.pidIdentities.set(pid, identity);
		}
	}

	/** Tracked descendants still running (identity-checked; stale pids drop out). */
	private aliveTracked(): number[] {
		const alive: number[] = [];
		for (const pid of this.trackedDescendants) {
			if (identityStale(pid, this.pidIdentities.get(pid))) {
				this.trackedDescendants.delete(pid);
				continue;
			}
			if (isRunning(pid)) alive.push(pid);
		}
		return alive;
	}

	private rootRunning(pid: number): boolean {
		return !this.childExited && isRunning(pid) && !identityStale(pid, this.pidIdentities.get(pid));
	}

	private async snapshotDescendants(pid: number): Promise<boolean> {
		const snapshot = await listDescendantsStrict(pid);
		// If the root disappeared during the listing, it may already have
		// reparented its children before ps saw them.
		if (!snapshot || !this.rootRunning(pid)) return false;
		this.snapshotSucceeded = true;
		for (const child of snapshot) this.trackDescendant(child);
		return true;
	}

	private async gracefulStop(): Promise<void> {
		// Forced cancellation path: skip RpcClient.stop() entirely. In Pi 1.10.0
		// stop() can clear pending RPCs during its own forced kill without
		// rejecting them, stranding a request until its 30s timeout; direct
		// signals let the exit watcher reject pending requests instead.
		if (this.skipClientStop) return;
		if (this.gracefulStopTried) return;
		// A failed RPC can reach reap just before Node delivers the exit
		// event. Don't mistake that exit for a stop we initiated.
		if (this.childPid && !this.childExited && !this.rootRunning(this.childPid)) return;
		this.gracefulStopTried = true;
		try {
			await raceTimeout(
				this.client.stop().then(
					() => undefined,
					() => undefined,
				),
				this.options.stopTimeoutMs,
			);
			dbg("reap client.stop race done");
		} catch {
			/* attempted; confirmation is checked separately */
		}
		await raceTimeout(this.exitPromise, 1200);
		dbg(`reap exit race done exited=${this.childExited}`);
	}

	private async reapAttempt(): Promise<"confirmed" | "retry" | "indeterminate"> {
		const pid = this.pidNow();
		if (!pid) {
			await this.gracefulStop();
			return "confirmed";
		}
		this.checkOwnership();
		// Capture descendants that detached or changed environment while the root
		// is still observable. A failed enumeration is not an empty snapshot.
		if (this.rootRunning(pid) && !(await this.snapshotDescendants(pid)) && this.rootRunning(pid)) return "retry";
		if (!this.scanOwned(pid)) return "retry";
		if (this.rootRunning(pid)) await this.gracefulStop();
		if (!this.scanOwned(pid)) return "retry";

		if (this.rootRunning(pid) || this.aliveTracked().length) {
			for (const child of this.aliveTracked()) signalPid(child, "SIGTERM");
			if (this.rootRunning(pid)) signalPid(pid, "SIGTERM");
			await waitForPidsGone([pid, ...this.trackedDescendants], 400);
			if (!this.scanOwned(pid)) return "retry";
			for (const child of this.aliveTracked()) signalPid(child, "SIGKILL");
			if (this.rootRunning(pid)) signalPid(pid, "SIGKILL");
			await raceTimeout(this.exitPromise, 1500);
			await waitForPidsGone([pid, ...this.trackedDescendants], 2500);
			if (!this.scanOwned(pid)) return "retry";
		}

		if (this.rootRunning(pid)) return "retry";
		if (this.aliveTracked().length) return "retry";
		// Without an isolated process session, a post-dispatch abrupt exit that
		// was never snapshotted stays indeterminate even after marker cleanup.
		if (!this.options.isolateProcess && !this.ownedSession && !this.snapshotSucceeded && this.promptDispatched) return "indeterminate";
		return "confirmed";
	}
}

function safePackageDir(): string | undefined {
	try {
		return getPackageDir();
	} catch {
		return undefined;
	}
}

export class RpcWorkerAdapter implements WorkerAdapter {
	private readonly options: RpcWorkerOptions;
	constructor(options: RpcWorkerOptions = {}) {
		this.options = options;
	}
	launch(spec: WorkerLaunchSpec, callbacks: WorkerCallbacks): WorkerHandle {
		return new RpcWorkerHandle(spec, callbacks, this.options);
	}
}
