import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { SCOPE_ENV, workerPrompt } from "./file-scope.ts";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { RpcClient, getPackageDir, type JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ActivityPhase } from "./types.ts";
import { buildWorkerArgs, type WorkerCliSpec } from "./presets.ts";
import {
	identityStale,
	isRunning,
	listDescendantsStrict,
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
	/** A dispatched run ended unexpectedly; only `done` confirms cleanup. */
	onUnexpectedExit?(outcome: { kind: "failed"; message: string }): void;
}

export type WorkerStartupFailure = "model_unavailable";

export type WorkerOutcome =
	| { kind: "completed"; text: string }
	| { kind: "failed"; message: string; startupFailure?: WorkerStartupFailure }
	| { kind: "cancelled"; message: string };

/**
 * Explicit classification for startup failures caused by the selected
 * provider/model being unavailable in this worker (e.g. a provider only
 * registered by an extension loaded in the primary). The supervisor uses
 * this — not broad error-text matching — to decide on its one fallback.
 */
export function isModelUnavailableFailure(text: string): boolean {
	return (
		/unknown provider/i.test(text) ||
		/unknown model/i.test(text) ||
		/model not found/i.test(text) ||
		/no such model/i.test(text) ||
		/model [^\n]*\bnot (found|available|registered|known)\b/i.test(text) ||
		/provider [^\n]*\bnot (found|available|registered|known)\b/i.test(text) ||
		/unable to (load|resolve) [^\n]*model/i.test(text) ||
		/no model (found|available|configured)/i.test(text)
	);
}

export const CANCELLED_MESSAGE = "The worker was cancelled before it finished.";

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
	cliPath?: string;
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
		return { kind: "cancelled", message: CANCELLED_MESSAGE };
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
	private readonly options: Required<Omit<RpcWorkerOptions, "cliPath">> & { cliPath?: string };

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
	private readonly trackedDescendants = new Set<number>();
	private readonly pidIdentities = new Map<number, string>();
	private opChain: Promise<unknown> = Promise.resolve();
	private readonly scopeReady?: { dir: string; marker: string; token: string };

	constructor(spec: WorkerLaunchSpec, callbacks: WorkerCallbacks, options: RpcWorkerOptions) {
		this.spec = spec;
		this.callbacks = callbacks;
		this.options = {
			cliPath: options.cliPath,
			abortTimeoutMs: options.abortTimeoutMs ?? 1000,
			settleGraceMs: options.settleGraceMs ?? 2000,
			stopTimeoutMs: options.stopTimeoutMs ?? 1500,
			pollMs: options.pollMs ?? 200,
		};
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

		const cliPath = options.cliPath ?? resolvePiCliPath(safePackageDir(), process.argv[1]);
		if (spec.filePolicy) {
			const dir = mkdtempSync(join(tmpdir(), "pss-scope-"));
			this.scopeReady = { dir, marker: join(dir, "ready"), token: randomUUID() };
		}
		this.client = new RpcClient({
			cliPath,
			cwd: spec.cwd,
			provider: spec.provider,
			model: spec.modelId,
			args: buildWorkerArgs(spec),
			...(this.scopeReady && { env: { [SCOPE_ENV]: JSON.stringify({
				type: spec.type, policy: spec.filePolicy, marker: this.scopeReady.marker, token: this.scopeReady.token,
			}) } }),
		});
		this.client.onEvent((event) => this.handleEvent(event));
		void this.run(cliPath);
	}

	get pid(): number | undefined {
		return this.childPid;
	}

	private finish(outcome: WorkerOutcome): void {
		if (this.doneResolved) return;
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

	private startupModelUnavailable(detail: string, error: unknown): boolean {
		// A scoped extension error is not a model error even if a dependency's
		// diagnostic happens to contain wording used by model selection.
		if (this.scopeReady && /Failed to load extension/i.test(this.client.getStderr())) return false;
		return isModelUnavailableFailure(`${detail}\n${error instanceof Error ? error.message : String(error)}`);
	}

	private async run(cliPath: string | undefined): Promise<void> {
		try {
			if (!cliPath) {
				this.resolveStartSettled();
				await this.reap();
				this.finish({
					kind: "failed",
					message: "Worker failed to start: could not locate the installed Pi CLI entry point.",
				});
				return;
			}
			try {
				await this.client.start();
			} catch (error) {
				this.resolveStartSettled();
				await this.reap();
				const detail = stderrExcerpt(this.client, error instanceof Error ? error.message : String(error));
				const unavailable = this.startupModelUnavailable(detail, error);
				this.finish(
					this.cancelRequested
						? { kind: "cancelled", message: CANCELLED_MESSAGE }
						: {
								kind: "failed",
								message: `Worker failed to start (model ${this.spec.provider}/${this.spec.modelId}): ${detail}`,
								...(unavailable ? { startupFailure: "model_unavailable" as const } : {}),
							},
				);
				return;
			}
			this.watchChildProcess();
			this.resolveStartSettled();

			if (this.cancelRequested) {
				await this.reap();
				this.finish({ kind: "cancelled", message: CANCELLED_MESSAGE });
				return;
			}

			// Verify the actual selected model before prompting; never prompt a substitute.
			try {
				const state = await this.client.getState();
				if (this.scopeReady) {
					let ready = false;
					try { ready = readFileSync(this.scopeReady.marker, "utf8") === this.scopeReady.token; } catch { /* not ready */ }
					if (!ready) {
						await this.reap();
						this.finish(this.cancelRequested ? { kind: "cancelled", message: CANCELLED_MESSAGE } : {
							kind: "failed",
							message: `Worker failed to start: file scope guard did not confirm activation. ${stderrExcerpt(this.client, "Check the worker extension and its dependencies.")}`,
						});
						return;
					}
				}
				const actual = state.model ? `${state.model.provider}/${state.model.id}` : undefined;
				const expected = `${this.spec.provider}/${this.spec.modelId}`;
				if (actual !== expected) {
					await this.reap();
					this.finish(
						this.cancelRequested
							? { kind: "cancelled", message: CANCELLED_MESSAGE }
							: {
									kind: "failed",
									message: `Worker failed to start: expected model ${expected} but Pi selected ${actual ?? "no model"}.`,
									// Pi could not select the requested model in this worker.
									startupFailure: "model_unavailable",
								},
					);
					return;
				}
			} catch (error) {
				await this.reap();
				const detail = stderrExcerpt(this.client, error instanceof Error ? error.message : String(error));
				const unavailable = this.startupModelUnavailable(detail, error);
				this.finish(
					this.cancelRequested
						? { kind: "cancelled", message: CANCELLED_MESSAGE }
						: {
								kind: "failed",
								message: `Worker failed to start (model ${this.spec.provider}/${this.spec.modelId}): ${detail}`,
								...(unavailable ? { startupFailure: "model_unavailable" as const } : {}),
							},
				);
				return;
			}

			if (this.cancelRequested || this.childExited) {
				await this.reap();
				this.finish(
					this.cancelRequested
						? { kind: "cancelled", message: CANCELLED_MESSAGE }
						: { kind: "failed", message: "The worker exited before it could be given its task." },
				);
				return;
			}

			let disposition: string;
			this.promptDispatched = true;
			try {
				// Plain-text framing keeps slash commands / prompt templates in the task literal.
				disposition = await this.client.prompt(workerPrompt(this.spec.task, this.spec.filePolicy));
			} catch (error) {
				await this.reap();
				this.finish(
					this.cancelRequested
						? { kind: "cancelled", message: CANCELLED_MESSAGE }
						: {
								kind: "failed",
								message: `Worker failed to start: ${stderrExcerpt(this.client, error instanceof Error ? error.message : String(error))}`,
							},
				);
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

			const outcome = classifyWorkerResult({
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
			this.finish(
				this.cancelRequested
					? { kind: "cancelled", message: CANCELLED_MESSAGE }
					: { kind: "failed", message: `The worker failed: ${error instanceof Error ? error.message : String(error)}` },
			);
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

	/**
	 * Reap the child, resolving `true` only once cleanup is *confirmed*:
	 * the root has exited and every tracked descendant is stopped (a zombie
	 * counts as stopped). Until then this keeps observing and retrying on
	 * later attempts; `done` therefore never resolves on unconfirmed cleanup.
	 * Bounded giving-up is the caller's job (supervisor teardown), which
	 * reports the limitation instead of claiming success.
	 */
	private reap(): Promise<boolean> {
		if (!this.reapPromise) {
			this.reapPromise = this.driveReap();
		}
		return this.reapPromise;
	}

	private async driveReap(): Promise<boolean> {
		let confirmed = await this.reapAttempt().catch(() => false);
		while (!confirmed) {
			dbg(`reap unconfirmed pid=${this.childPid}; continuing to observe`);
			await new Promise((resolve) => setTimeout(resolve, this.options.pollMs));
			confirmed = await this.reapAttempt().catch(() => false);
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

	private async reapAttempt(): Promise<boolean> {
		const pid = this.pidNow();
		dbg(`reap attempt pid=${pid} skipStop=${this.skipClientStop}`);
		if (!pid) {
			// Never spawned (or RpcClient already owns a failed start): nothing to confirm.
			await this.gracefulStop();
			return true;
		}
		// Snapshot descendants before any operation that could kill the root.
		// On enumeration failure, retry next attempt with the root still alive:
		// never kill the root on the basis of a failed listing.
		if (this.rootRunning(pid)) {
			if (!(await this.snapshotDescendants(pid))) return false;
		}
		await this.gracefulStop();

		let rootRunning = this.rootRunning(pid);
		let alive = this.aliveTracked();
		if (!rootRunning && alive.length === 0) {
			if (this.snapshotSucceeded) return true;
			// Failed startup whose child already exited before any task was
			// dispatched needs no task-process snapshot.
			if (!this.promptDispatched) return true;
			// A dispatched worker disappeared before a successful snapshot:
			// cleanup stays unconfirmed (no after-the-fact PPID listing).
			return false;
		}
		if (rootRunning) {
			// Same guard before escalating signals.
			if (!(await this.snapshotDescendants(pid))) return false;
		}

		for (const child of this.aliveTracked()) signalPid(child, "SIGTERM");
		if (this.rootRunning(pid)) signalPid(pid, "SIGTERM");
		await waitForPidsGone([pid, ...this.trackedDescendants], 400);
		for (const child of this.aliveTracked()) signalPid(child, "SIGKILL");
		if (this.rootRunning(pid)) signalPid(pid, "SIGKILL");
		await raceTimeout(this.exitPromise, 1500);
		await waitForPidsGone([pid, ...this.trackedDescendants], 2500);

		rootRunning = this.rootRunning(pid);
		alive = this.aliveTracked();
		const confirmed =
			!rootRunning && alive.length === 0 && (this.snapshotSucceeded || !this.promptDispatched);
		dbg(`reap attempt confirmed=${confirmed} rootRunning=${rootRunning} alive=[${alive.join(",")}]`);
		return confirmed;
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
