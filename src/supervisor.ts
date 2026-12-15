import { randomBytes } from "node:crypto";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { MAX_ACTIVE_WORKERS, presetNeedsWebTools } from "./presets.ts";
import type { InboxStore } from "./inbox.ts";
import type { CreatedFork, ForkRequest } from "./forks.ts";
import { loadSubagentSettings, selectWorkerModel, type SubagentSettings } from "./settings.ts";
import {
	ToolError,
	type ActiveJobInfo,
	type ActivityInfo,
	type ActivityPhase,
	type ContextMode,
	type Outcome,
	type StartJobInput,
	type SelectedModel,
	type WorkerType,
} from "./types.ts";
import { WEB_TOOLS_MISSING_MESSAGE } from "./web-tools.ts";
import { CANCELLED_MESSAGE, type WorkerActivityUpdate, type WorkerAdapter, type WorkerHandle, type WorkerOutcome } from "./worker.ts";

export interface DispatchSnapshot {
	cwd: string;
	agentDir: string;
	sessionDir: string;
	parentSessionFile: string | undefined;
	primaryModel: SelectedModel | undefined;
	branch: readonly SessionEntry[];
	toolCallId: string;
	projectTrusted: boolean;
	modelExists: (provider: string, id: string) => boolean;
	defaultThinkingFor: (provider: string, id: string) => ThinkingLevelFor;
}

export type ThinkingLevelFor = SelectedModel["thinking"];

export interface SupervisorDeps {
	inbox: InboxStore;
	adapter: WorkerAdapter;
	createFork: (request: ForkRequest) => CreatedFork;
	resolveWebToolsEntry: (context: {
		cwd: string;
		agentDir: string;
		projectTrusted: boolean;
	}) => Promise<string | undefined>;
	loadSettings?: (agentDir: string) => Promise<{ settings: SubagentSettings; error?: string }>;
	sendNotice: (notice: { jobId: string; name: string; outcome: Outcome }) => void;
	onStatusChange: (rows: string[] | undefined) => void;
	notifyWarning?: (message: string) => void;
	/** Test seam: fired synchronously when navigation invalidates generation. */
	onGenerationInvalidated?: () => void;
	nowWall?: () => Date;
	nowMono?: () => number;
	makeJobId?: () => string;
	/** Status widget refresh interval; primarily for tests. */
	widgetIntervalMs?: number;
	/**
	 * Bounded wait for confirmed worker cleanup during silent teardown
	 * (tree navigation / shutdown). Unconfirmed jobs stay `cancelling`
	 * with their slot occupied, a diagnostic is surfaced, and teardown
	 * proceeds rather than hanging or claiming success.
	 */
	cleanupConfirmTimeoutMs?: number;
}

interface JobActivity {
	phase: ActivityPhase;
	tool?: string;
	startedAt: string;
	startedMono: number;
}

interface Job {
	jobId: string;
	name: string;
	type: WorkerType;
	context: ContextMode;
	state: "running" | "cancelling";
	startedAt: string;
	startedMono: number;
	activity: JobActivity;
	/** Displayed in place of a tool activity until its label is ready. */
	widgetActivityOverride?: JobActivity;
	toolRevealTimer?: ReturnType<typeof setTimeout>;
	generation: number;
	handle: WorkerHandle | undefined;
	cancelRequested: boolean;
	silentCancel: boolean;
	finished: boolean;
	crashPublication?: Promise<void>;
	terminalPromise: Promise<void>;
	resolveTerminal: () => void;
}

export interface StatusPayload {
	capacity: { limit: number; occupied: number; available: number };
	active: ActiveJobInfo[];
	unread: Array<{ jobId: string; name: string; outcome: Outcome }>;
}

const TOOL_REVEAL_DELAY_MS = 250;

function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	return minutes > 0 ? `${minutes}m${seconds % 60}s` : `${seconds}s`;
}

export function formatStatusWidget(
	jobs: ReadonlyArray<Pick<Job, "name" | "type" | "activity" | "startedMono">>,
	nowMono: number,
): string[] | undefined {
	if (jobs.length === 0) return undefined;
	return jobs.map((job) => {
		const chars = Array.from(job.name);
		const name = chars.length <= 40 ? job.name : `${chars.slice(0, 35).join("")}…`;
		const { phase, tool, startedMono } = job.activity;
		const activity = phase === "responding" ? "thinking" : phase === "tool" ? tool || phase : phase;
		return `[${job.type}] ${name} · ${activity} · ${formatElapsed(nowMono - startedMono)} / ${formatElapsed(nowMono - job.startedMono)}`;
	});
}

/**
 * Per-primary-session supervisor: owns active jobs, terminal
 * transitions, inbox persistence before notice delivery, and navigation
 * generation invalidation. A `cancelling` job still occupies its slot.
 */
export type StartResult = { jobs: Array<{ jobId: string; name: string; state: "running" }> };

export class Supervisor {
	private readonly deps: Required<
		Pick<SupervisorDeps, "loadSettings" | "nowWall" | "nowMono" | "makeJobId" | "widgetIntervalMs" | "cleanupConfirmTimeoutMs">
	> &
		Omit<SupervisorDeps, "loadSettings" | "nowWall" | "nowMono" | "makeJobId" | "widgetIntervalMs" | "cleanupConfirmTimeoutMs">;
	private readonly active = new Map<string, Job>();
	// Known outcomes, including a crashed worker whose slot is still occupied.
	private readonly terminalJobs = new Map<string, { name: string; outcome: Outcome }>();
	private generation = 0;
	private disposed = false;
	private widgetTimer: ReturnType<typeof setInterval> | undefined;

	constructor(deps: SupervisorDeps) {
		this.deps = {
			...deps,
			loadSettings: deps.loadSettings ?? loadSubagentSettings,
			nowWall: deps.nowWall ?? (() => new Date()),
			nowMono: deps.nowMono ?? (() => performance.now()),
			makeJobId: deps.makeJobId ?? (() => randomBytes(6).toString("hex")),
			widgetIntervalMs: deps.widgetIntervalMs ?? 1000,
			cleanupConfirmTimeoutMs: deps.cleanupConfirmTimeoutMs ?? 8000,
		};
	}

	private newJobId(preparedIds: ReadonlySet<string>): string {
		for (let attempt = 0; attempt < 100; attempt++) {
			const jobId = this.deps.makeJobId();
			if (!this.active.has(jobId) && !this.terminalJobs.has(jobId) && !preparedIds.has(jobId)) return jobId;
		}
		throw new ToolError("invalid_input", "Could not allocate a unique job ID.");
	}

	/**
	 * Accept a start request. Slot reservation is synchronous (no awaits
	 * before it), so simultaneous starts cannot oversubscribe capacity.
	 * The worker launches asynchronously; later failures land in the inbox.
	 */
	start(entries: readonly StartJobInput[], snapshot: DispatchSnapshot): StartResult {
		if (this.disposed) {
			throw new ToolError("invalid_input", "This session is shutting down; workers can no longer be started in it.");
		}
		const available = MAX_ACTIVE_WORKERS - this.active.size;
		if (entries.length > available) {
			throw new ToolError("at_capacity", `Requested ${entries.length} worker slots; ${available} available.`);
		}
		const preparedIds = new Set<string>();
		const prepared = entries.map((entry) => {
			const jobId = this.newJobId(preparedIds);
			preparedIds.add(jobId);
			return { entry, job: this.prepareJob(entry, jobId) };
		});
		const jobs = prepared.map(({ job: { jobId, name } }) => ({ jobId, name, state: "running" as const }));
		for (const { job } of prepared) this.active.set(job.jobId, job);
		this.refreshWidget();
		for (const { job, entry } of prepared) void this.launch(job, entry, snapshot);
		return { jobs };
	}

	private prepareJob(input: StartJobInput, jobId: string): Job {
		const nowMono = this.deps.nowMono();
		let resolveTerminal!: () => void;
		const terminalPromise = new Promise<void>((resolve) => {
			resolveTerminal = resolve;
		});
		return {
			jobId,
			name: input.name,
			type: input.type,
			context: input.context,
			state: "running",
			startedAt: this.deps.nowWall().toISOString(),
			startedMono: nowMono,
			activity: {
				phase: "starting",
				startedAt: this.deps.nowWall().toISOString(),
				startedMono: nowMono,
			},
			generation: this.generation,
			handle: undefined,
			cancelRequested: false,
			silentCancel: false,
			finished: false,
			terminalPromise,
			resolveTerminal,
		};
	}

	private async launch(
		job: Job,
		input: StartJobInput,
		snapshot: DispatchSnapshot,
	): Promise<void> {
		try {
			if (job.cancelRequested) {
				await this.finish(job, { kind: "cancelled", message: CANCELLED_MESSAGE });
				return;
			}
			if (!snapshot.parentSessionFile) {
				throw new Error("The primary session file is unavailable, so a worker fork cannot be created.");
			}
			const loaded = await this.deps.loadSettings(snapshot.agentDir);
			if (loaded.error) this.deps.notifyWarning?.(loaded.error);
			if (job.cancelRequested) {
				await this.finish(job, { kind: "cancelled", message: CANCELLED_MESSAGE });
				return;
			}
			const model = selectWorkerModel({
				configured: loaded.settings[input.type],
				primary: snapshot.primaryModel,
				modelExists: snapshot.modelExists,
				defaultThinkingFor: snapshot.defaultThinkingFor,
			});

			let webToolsEntry: string | undefined;
			if (presetNeedsWebTools(input.type)) {
				webToolsEntry = await this.deps.resolveWebToolsEntry({
					cwd: snapshot.cwd,
					agentDir: snapshot.agentDir,
					projectTrusted: snapshot.projectTrusted,
				});
				if (!webToolsEntry) throw new Error(WEB_TOOLS_MISSING_MESSAGE);
			}
			if (job.cancelRequested) {
				await this.finish(job, { kind: "cancelled", message: CANCELLED_MESSAGE });
				return;
			}

			const fork = this.deps.createFork({
				cwd: snapshot.cwd,
				sessionDir: snapshot.sessionDir,
				parentSessionFile: snapshot.parentSessionFile,
				name: input.name,
				context: input.context,
				toolCallId: snapshot.toolCallId,
				branch: snapshot.branch,
			});
			if (job.cancelRequested) {
				await this.finish(job, { kind: "cancelled", message: CANCELLED_MESSAGE });
				return;
			}

			// `handle.done` resolves only after confirmed cleanup, so reaching
			// finish() is proof the worker stopped and the slot may be freed.
			// One fallback: a *configured* model the worker cannot load because
			// its provider/model is unavailable there (e.g. registered by an
			// extension only loaded in the primary) retries once with the
			// captured primary model+thinking, reusing job, slot, and fork.
			// The task is never sent before model verification in the adapter,
			// so the failed attempt sent nothing. No retry on cancellation,
			// ordinary failures, or for the same unavailable model.
			const configuredRef =
				model.source === "configured" ? { provider: model.provider, id: model.id } : undefined;
			let currentModel: SelectedModel = model;
			let firstFailureMessage: string | undefined;
			for (let attempt = 0; attempt < 2; attempt++) {
				const handle = this.deps.adapter.launch(
					{
						type: input.type,
						cwd: snapshot.cwd,
						agentDir: snapshot.agentDir,
						sessionDir: snapshot.sessionDir,
						sessionFile: fork.sessionFile,
						webToolsEntry,
						projectTrusted: snapshot.projectTrusted,
						offline: process.env.PI_OFFLINE === "1",
						thinking: currentModel.thinking,
						provider: currentModel.provider,
						modelId: currentModel.id,
						task: input.task,
						...(input.filePolicy && { filePolicy: input.filePolicy }),
					},
					{
						onActivity: (update) => this.setActivity(job, update),
						onUnexpectedExit: (outcome) => this.publishCrash(job, outcome),
					},
				);
				job.handle = handle;
				if (job.cancelRequested) {
					void handle.cancel().catch(() => undefined);
				}
				let outcome = await handle.done;
				const primary = snapshot.primaryModel;
				const primaryDiffers =
					configuredRef &&
					primary &&
					(primary.provider !== configuredRef.provider || primary.id !== configuredRef.id);
				if (
					attempt === 0 &&
					configuredRef &&
					primaryDiffers &&
					outcome.kind === "failed" &&
					outcome.startupFailure === "model_unavailable" &&
					!job.cancelRequested &&
					primary
				) {
					firstFailureMessage = outcome.message;
					currentModel = { ...primary };
					this.setActivity(job, { phase: "starting" }, true);
					continue;
				}
				if (outcome.kind === "failed" && outcome.startupFailure === "model_unavailable" && configuredRef) {
					const configuredText = `${configuredRef.provider}/${configuredRef.id}`;
					outcome = {
						kind: "failed",
						message: firstFailureMessage
							? `Worker failed to start with configured model ${configuredText} (unavailable in the worker: ${firstFailureMessage}) and with the primary model ${currentModel.provider}/${currentModel.id} (also unavailable: ${outcome.message}). If the configured model comes from an extension-loaded provider, workers cannot load it; use a built-in/configured provider model instead.`
							: `Worker failed to start with configured model ${configuredText} (unavailable in the worker: ${outcome.message}). The primary model is the same model, so no fallback was attempted; if it comes from an extension-loaded provider, workers cannot load it.`,
					};
				}
				await this.finish(job, outcome);
				break;
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await this.finish(
				job,
				job.cancelRequested
					? { kind: "cancelled", message: CANCELLED_MESSAGE }
					: { kind: "failed", message: `Worker failed to start: ${message}` },
			);
		}
	}

	private publishCrash(job: Job, outcome: { kind: "failed"; message: string }): void {
		if (job.finished || job.cancelRequested || job.crashPublication) return;
		job.state = "cancelling";
		job.crashPublication = this.publishResult(job, outcome, false);
		this.setActivity(job, { phase: "stopping" });
	}

	private async finish(job: Job, outcome: WorkerOutcome): Promise<void> {
		if (job.finished) return;
		job.finished = true;
		this.cancelToolReveal(job);
		if (job.crashPublication) {
			// `done` now confirms cleanup. Do not write or announce a second result.
			try {
				await job.crashPublication;
			} finally {
				this.releaseSlot(job);
			}
		} else {
			await this.publishResult(job, outcome, true);
		}
	}

	private releaseSlot(job: Job): void {
		this.active.delete(job.jobId);
		this.refreshWidget();
		job.resolveTerminal();
	}

	/** Persist to the owner inbox before sending any notice. */
	private async publishResult(job: Job, outcome: WorkerOutcome, cleanupConfirmed: boolean): Promise<void> {
		const resultOutcome: Outcome = outcome.kind;
		const message = outcome.kind === "completed" ? outcome.text : outcome.message;
		let persisted = true;
		let persistError: unknown;
		try {
			await this.deps.inbox.put(job.jobId, {
				name: job.name,
				outcome: resultOutcome,
				finishedAt: this.deps.nowWall().toISOString(),
				read: false,
				message,
			});
		} catch (error) {
			persisted = false;
			persistError = error;
		}
		this.terminalJobs.set(job.jobId, { name: job.name, outcome: resultOutcome });
		if (cleanupConfirmed) this.releaseSlot(job);
		if (!persisted) {
			try {
				this.deps.notifyWarning?.(
					`Subagent "${job.name}" (${job.jobId}) finished as ${resultOutcome}, but its result could not be saved to the inbox: ${
						persistError instanceof Error ? persistError.message : String(persistError)
					}`,
				);
			} catch {
				/* warning delivery is best effort */
			}
			return;
		}
		if (!job.silentCancel && job.generation === this.generation && !this.disposed) {
			try {
				this.deps.sendNotice({ jobId: job.jobId, name: job.name, outcome: resultOutcome });
			} catch {
				/* inbox persistence is independent of notice delivery */
			}
		}
	}

	private setActivity(job: Job, update: WorkerActivityUpdate, force = false): void {
		if (job.finished || (job.crashPublication && update.phase !== "stopping")) return;
		const tool = update.phase === "tool" ? update.tool : undefined;
		if (!force && job.activity.phase === update.phase && job.activity.tool === tool) return;
		const previousDisplay = job.widgetActivityOverride ?? job.activity;
		const startedMono = this.deps.nowMono();
		const activity: JobActivity = {
			phase: update.phase,
			tool,
			startedAt: this.deps.nowWall().toISOString(),
			startedMono,
		};
		job.activity = activity;

		this.cancelToolReveal(job);
		if (activity.phase === "tool") {
			// Keep the visible clock running while the tool is pending, but don't
			// keep showing an old tool name if another tool has replaced it.
			job.widgetActivityOverride = previousDisplay.phase === "tool"
				? { ...activity, phase: "responding", tool: undefined }
				: previousDisplay;
			if (!this.disposed && !job.cancelRequested) {
				job.toolRevealTimer = setTimeout(() => {
					job.toolRevealTimer = undefined;
					job.widgetActivityOverride = undefined;
					this.refreshWidget();
				}, TOOL_REVEAL_DELAY_MS);
				job.toolRevealTimer.unref?.();
			}
		} else {
			job.widgetActivityOverride = undefined;
		}
		this.refreshWidget();
	}

	private cancelToolReveal(job: Job): void {
		if (job.toolRevealTimer !== undefined) {
			clearTimeout(job.toolRevealTimer);
			job.toolRevealTimer = undefined;
		}
	}

	private activityInfo(job: Job): ActivityInfo {
		const nowMono = this.deps.nowMono();
		const elapsed = Math.max(0, Math.floor((nowMono - job.activity.startedMono) / 1000));
		const info: ActivityInfo = {
			phase: job.activity.phase,
			startedAt: job.activity.startedAt,
			elapsedSeconds: elapsed,
			...(job.activity.phase === "tool" && job.activity.tool ? { tool: job.activity.tool } : {}),
		};
		// Present `tool` right after `phase` in serialized output.
		if (info.tool) {
			const { tool, ...rest } = info;
			return { phase: rest.phase, tool, startedAt: rest.startedAt, elapsedSeconds: rest.elapsedSeconds };
		}
		return info;
	}

	async status(): Promise<StatusPayload> {
		const nowMono = this.deps.nowMono();
		const unread = await this.deps.inbox.listUnread();
		return {
			capacity: {
				limit: MAX_ACTIVE_WORKERS,
				occupied: this.active.size,
				available: MAX_ACTIVE_WORKERS - this.active.size,
			},
			active: [...this.active.values()].map((job) => ({
				jobId: job.jobId,
				name: job.name,
				type: job.type,
				state: job.state,
				startedAt: job.startedAt,
				elapsedSeconds: Math.max(0, Math.floor((nowMono - job.startedMono) / 1000)),
				activity: this.activityInfo(job),
			})),
			unread,
		};
	}

	async result(jobId: string): Promise<{
		jobId: string;
		name: string;
		outcome: Outcome;
		finishedAt: string;
		message: string;
	}> {
		const job = this.active.get(jobId);
		if (job && !this.terminalJobs.has(jobId)) {
			throw new ToolError(
				"result_not_ready",
				`Subagent "${job.name}" (${jobId}) has not finished yet (state: ${job.state}). If there’s nothing else useful to do, end your turn. Collect the result after the completion notice.`,
			);
		}
		const record = await this.deps.inbox.markRead(jobId);
		if (!record) {
			if (this.terminalJobs.has(jobId)) {
				throw new ToolError(
					"inbox_unavailable",
					`Subagent ${jobId} finished, but its result could not be stored in the inbox.`,
				);
			}
			throw new ToolError("unknown_job", `Unknown subagent job ${jobId} in this session.`);
		}
		return {
			jobId,
			name: record.name,
			outcome: record.outcome,
			finishedAt: record.finishedAt,
			message: record.message,
		};
	}

	async cancel(jobId: string): Promise<{ jobId: string; name: string; state: string }> {
		const job = this.active.get(jobId);
		if (job) {
			if (job.state === "cancelling") {
				return { jobId, name: job.name, state: "cancelling" };
			}
			job.state = "cancelling";
			job.cancelRequested = true;
			this.setActivity(job, { phase: "stopping" }, true);
			this.refreshWidget();
			if (job.handle) {
				void job.handle.cancel().then(
					() => undefined,
					() => undefined,
				);
			}
			return { jobId, name: job.name, state: "cancelling" };
		}
		// Terminal in this session: report its outcome without another stop or notice.
		const terminal = this.terminalJobs.get(jobId);
		if (terminal) {
			return { jobId, name: terminal.name, state: terminal.outcome };
		}
		// Only a successful lookup that confirms absence may report unknown_job;
		// an inbox read failure propagates as inbox_unavailable.
		const data = await this.deps.inbox.readAll();
		const record = Object.hasOwn(data, jobId) ? data[jobId] : undefined;
		if (record) {
			this.terminalJobs.set(jobId, { name: record.name, outcome: record.outcome });
			return { jobId, name: record.name, state: record.outcome };
		}
		throw new ToolError("unknown_job", `Unknown subagent job ${jobId} in this session.`);
	}

	private async cancelAllSilent(): Promise<void> {
		// Invalidate the outgoing owner's notices before cancelling anything.
		this.generation++;
		try {
			this.deps.onGenerationInvalidated?.();
		} catch {
			/* observer must not break teardown */
		}
		const jobs = [...this.active.values()];
		for (const job of jobs) {
			job.silentCancel = true;
			job.cancelRequested = true;
			job.state = "cancelling";
			this.setActivity(job, { phase: "stopping" }, true);
		}
		await Promise.all(
			jobs.map(async (job) => {
				const settled = (async () => {
					try {
						await job.handle?.cancel();
					} catch {
						/* cleanup confirmation is observed via terminalPromise below */
					}
					await job.terminalPromise;
				})();
				let timer: ReturnType<typeof setTimeout> | undefined;
				const timedOut = new Promise<"timeout">((resolve) => {
					timer = setTimeout(() => resolve("timeout"), this.deps.cleanupConfirmTimeoutMs);
					timer.unref?.();
				});
				const result = await Promise.race([settled.then(() => "done" as const), timedOut]);
				if (timer) clearTimeout(timer);
				if (result === "timeout" && !job.finished) {
					this.deps.notifyWarning?.(
						`Subagent "${job.name}" (${job.jobId}) could not be confirmed stopped within ${this.deps.cleanupConfirmTimeoutMs}ms; it remains cancelling and its slot stays occupied until cleanup is confirmed.`,
					);
				}
			}),
		);
	}

	/** Committed `/tree` navigation in the same session: cancel silently, keep the supervisor. */
	async handleSessionTree(): Promise<void> {
		await this.cancelAllSilent();
		this.refreshWidget();
	}

	/** Session replacement or quit: invalidate notices, reap workers, stop timers. */
	async shutdown(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		try {
			await this.cancelAllSilent();
		} finally {
			this.stopWidgetTimer();
			try {
				this.deps.onStatusChange(undefined);
			} catch {
				/* ignore */
			}
		}
	}

	private refreshWidget(): void {
		if (this.disposed) return;
		try {
			const jobs = [...this.active.values()].map((job) =>
				job.widgetActivityOverride ? { ...job, activity: job.widgetActivityOverride } : job,
			);
			this.deps.onStatusChange(formatStatusWidget(jobs, this.deps.nowMono()));
		} catch {
			/* widget is best effort */
		}
		if (this.active.size > 0 && !this.widgetTimer) {
			this.widgetTimer = setInterval(() => this.refreshWidget(), this.deps.widgetIntervalMs);
			this.widgetTimer.unref?.();
		} else if (this.active.size === 0) {
			this.stopWidgetTimer();
		}
	}

	private stopWidgetTimer(): void {
		if (this.widgetTimer) {
			clearInterval(this.widgetTimer);
			this.widgetTimer = undefined;
		}
	}
}
