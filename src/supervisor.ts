import { randomBytes } from "node:crypto";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { resolveLoadout, type ToolSource } from "./worker-loadout.ts";
import type { InboxStore } from "./inbox.ts";
import type { CreatedFork, ForkRequest } from "./forks.ts";
import type { Capability, Catalog } from "./settings.ts";
import {
	MAX_ACTIVE_WORKERS,
	ToolError,
	type Access,
	type ActiveJobInfo,
	type ActivityInfo,
	type ActivityPhase,
	type ContextMode,
	type Outcome,
	type StartJobInput,
	type SelectedModel,
} from "./types.ts";
import { CANCELLED_MESSAGE, type WorkerActivityUpdate, type WorkerAdapter, type WorkerHandle, type WorkerOutcome } from "./worker.ts";

export interface DispatchSnapshot {
	cwd: string;
	agentDir: string;
	sessionDir: string;
	parentSessionFile: string | undefined;
	inheritedTools: readonly ToolSource[];
	branch: readonly SessionEntry[];
	toolCallId: string;
	projectTrusted: boolean;
}

export interface CompletionNotice { jobId: string; name: string; outcome: Outcome; runtime: string }

export interface SupervisorDeps {
	inbox: InboxStore;
	adapter: WorkerAdapter;
	createFork: (request: ForkRequest) => CreatedFork;
	catalog: Catalog;
	resolveLoadout?: typeof resolveLoadout;
	sendNotice: (notice: CompletionNotice) => void;
	sendNudge: () => void;
	sendReminder?: (message: string) => void;
	armReminder?: (callback: () => void, delayMs: number) => () => void;
	armLaunch?: (callback: () => void, delayMs: number) => () => void;
	onStatusChange: (rows: string[] | undefined) => void;
	/** Optional styling applied to finished rows while their completion notices are pending. */
	styleFinishedRow?: (row: string) => string;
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
	model: string;
	inherited: boolean;
	finishedRuntime?: string;
	stopReminder?: () => void;
	stopLaunch?: () => void;
	crashRuntime?: string;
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
	cleanupIndeterminate?: boolean;
	terminalPromise: Promise<void>;
	resolveTerminal: () => void;
}

export interface StatusPayload {
	capacity: { limit: number; occupied: number; available: number };
	active: ActiveJobInfo[];
	unread: Array<{ jobId: string; name: string; outcome: Outcome }>;
}

const TOOL_REVEAL_DELAY_MS = 250;
const COMPLETION_NUDGE_DELAY_MS = 30_000;
const LAUNCH_STAGGER_MS = 500;

interface PendingCompletion {
	notice: CompletionNotice;
	queuedAtMono?: number;
	nudged: boolean;
}

function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	if (!minutes) return `${seconds}s`;
	return `${minutes}m${seconds % 60 ? `${seconds % 60}s` : ""}`;
}

export function formatStatusWidget(
	jobs: ReadonlyArray<Pick<Job, "name" | "model" | "inherited" | "finishedRuntime" | "activity" | "startedMono">>,
	nowMono: number,
	styleFinishedRow?: (row: string) => string,
): string[] | undefined {
	if (jobs.length === 0) return undefined;
	return jobs.map((job) => {
		const chars = Array.from(job.name);
		const name = chars.length <= 40 ? job.name : `${chars.slice(0, 35).join("")}…`;
		const { phase, tool, startedMono } = job.activity;
		const activity = phase === "responding" ? "thinking" : phase === "tool" ? tool || phase : phase;
		const label = `${job.inherited ? "●" : "○"} [${job.model}] ${name} · `;
		if (job.finishedRuntime) {
			const row = label + `finished · ${job.finishedRuntime} total`;
			return styleFinishedRow ? styleFinishedRow(row) : row;
		}
		return label + `${activity} · ${formatElapsed(nowMono - startedMono)} / ${formatElapsed(nowMono - job.startedMono)}`;
	});
}

export function selectCapabilities(access: Access, catalog: Catalog): Capability[] {
 const explicitNames = access === "inherit" ? [] : access.enable ?? [];
 const selected: Capability[] = [];
 const seen = new Set<string>();
 for (const name of explicitNames) {
  const capability = catalog.capabilities.get(name);
  if (!capability) throw new ToolError("invalid_input", `Unknown capability: ${name}.`);
  if (seen.has(name)) continue;
  seen.add(name);
  selected.push(capability);
 }
 for (const [name, capability] of catalog.capabilities) {
  const automatic = access === "inherit"
   ? capability.loading === "inherit" || capability.loading === "always"
   : capability.loading === "always";
  if (!automatic || seen.has(name)) continue;
  seen.add(name);
  selected.push(capability);
 }
 return selected;
}

export type StartResult = { jobs: Array<{ jobId: string; name: string; state: "running" }> };

/**
 * Per-primary-session supervisor: owns active jobs, terminal
 * transitions, inbox persistence before notice delivery, and navigation
 * generation invalidation. A `cancelling` job still occupies its slot.
 */
export class Supervisor {
	private readonly deps: SupervisorDeps & Required<Pick<SupervisorDeps, "resolveLoadout" | "nowWall" | "nowMono" | "makeJobId" | "armLaunch" | "widgetIntervalMs" | "cleanupConfirmTimeoutMs">>;
	private readonly finishedRows = new Map<string, Job>();
	private readonly saving = new Map<string, Job>();
	private readonly pending = new Map<string, PendingCompletion>();
	private escapeBatch?: Set<string>;

	acknowledge(jobId: string): void {
		if (this.pending.delete(jobId)) {
			this.finishedRows.delete(jobId);
			this.refreshWidget();
		}
	}

	observeEscape(signal: AbortSignal): void {
		if (this.escapeBatch || signal.aborted) return;
		const batch = this.escapeBatch = new Set(this.pending.keys());
		queueMicrotask(() => {
			// The stock editor clears the queue and aborts synchronously in
			// response to Escape. A consumed key or closed picker does neither.
			if (this.escapeBatch === batch && !signal.aborted) this.settled(false);
		});
	}

	settled(aborted: boolean): void {
		const batch = this.escapeBatch;
		this.escapeBatch = undefined;
		if (!batch) return;
		for (const id of batch) {
			const entry = this.pending.get(id);
			if (entry && (aborted || this.held.delete(id))) this.deliver(entry);
		}
		this.held.clear();
	}

	private readonly held = new Set<string>();

	private deliver(entry: PendingCompletion): void {
		// Age starts with the first actual send, not while Escape recovery holds delivery.
		if (entry.queuedAtMono === undefined) entry.queuedAtMono = this.deps.nowMono();
		try { this.deps.sendNotice(entry.notice); } catch { /* inbox remains durable */ }
	}

	maybeNudgeCompletionNotices(): void {
		if (this.disposed || this.escapeBatch || this.pending.size === 0) return;
		const nowMono = this.deps.nowMono();
		let eligible = false;
		for (const entry of this.pending.values()) {
			if (entry.nudged || entry.queuedAtMono === undefined) continue;
			if (nowMono - entry.queuedAtMono < COMPLETION_NUDGE_DELAY_MS) continue;
			entry.nudged = true;
			eligible = true;
		}
		if (!eligible) return;
		try { this.deps.sendNudge(); } catch { /* nudge is best effort */ }
	}

	private readonly active = new Map<string, Job>();
	// Known outcomes, including a crashed worker whose slot is still occupied.
	private readonly terminalJobs = new Map<string, { name: string; outcome: Outcome }>();
	private generation = 0;
	private disposed = false;
	private widgetTimer: ReturnType<typeof setInterval> | undefined;

	constructor(deps: SupervisorDeps) {
		this.deps = {
			...deps,
			resolveLoadout: deps.resolveLoadout ?? resolveLoadout,
			nowWall: deps.nowWall ?? (() => new Date()),
			nowMono: deps.nowMono ?? (() => performance.now()),
			makeJobId: deps.makeJobId ?? (() => randomBytes(6).toString("hex")),
			armLaunch: deps.armLaunch ?? ((callback, delayMs) => {
				const timer = setTimeout(callback, delayMs);
				timer.unref?.();
				return () => clearTimeout(timer);
			}),
			widgetIntervalMs: deps.widgetIntervalMs ?? 1000,
			cleanupConfirmTimeoutMs: deps.cleanupConfirmTimeoutMs ?? 8000,
		};
	}

	private newJobId(preparedIds: ReadonlySet<string>): string {
		for (let attempt = 0; attempt < 100; attempt++) {
			const jobId = this.deps.makeJobId();
			if (!this.active.has(jobId) && !this.terminalJobs.has(jobId) && !this.saving.has(jobId) && !preparedIds.has(jobId)) return jobId;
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
		const prepared = entries.map((entry, index) => {
			const model = this.deps.catalog.models.get(entry.model);
			if (!model) throw new ToolError("invalid_input", `Unknown model alias: ${entry.model}.`);
			const capabilities = selectCapabilities(entry.access, this.deps.catalog);
			const jobId = this.newJobId(preparedIds);
			preparedIds.add(jobId);
			return { entry, model, capabilities, job: this.prepareJob(entry, jobId, index === 0 ? "starting" : "scheduled") };
		});
		const jobs = prepared.map(({ job: { jobId, name } }) => ({ jobId, name, state: "running" as const }));
		for (const { job } of prepared) this.active.set(job.jobId, job);
		this.refreshWidget();
		for (const [index, { job, entry, model, capabilities }] of prepared.entries()) {
			if (index === 0) {
				void this.launch(job, entry, snapshot, model, capabilities);
			} else {
				this.scheduleLaunch(job, index * LAUNCH_STAGGER_MS, () => this.launch(job, entry, snapshot, model, capabilities));
			}
		}
		return { jobs };
	}

	private scheduleLaunch(job: Job, delayMs: number, launch: () => Promise<void>): void {
		const stop = this.deps.armLaunch(() => {
			job.stopLaunch = undefined;
			if (job.finished || job.cancelRequested || this.disposed || job.generation !== this.generation) return;
			if (job.activity.phase !== "scheduled") return;
			this.setActivity(job, { phase: "starting" }, true);
			void launch();
		}, delayMs);
		if (job.finished || job.cancelRequested || this.disposed || job.generation !== this.generation || job.activity.phase !== "scheduled") {
			stop();
			return;
		}
		job.stopLaunch = stop;
	}

	private disarmLaunch(job: Job): void {
		const stop = job.stopLaunch;
		job.stopLaunch = undefined;
		stop?.();
	}

	private prepareJob(input: StartJobInput, jobId: string, phase: ActivityPhase = "starting"): Job {
		const nowMono = this.deps.nowMono();
		let resolveTerminal!: () => void;
		const terminalPromise = new Promise<void>((resolve) => {
			resolveTerminal = resolve;
		});
		return {
			jobId,
			name: input.name,
			model: input.model,
			inherited: input.access === "inherit",
			context: input.context,
			state: "running",
			startedAt: this.deps.nowWall().toISOString(),
			startedMono: nowMono,
			activity: {
				phase,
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
		model: SelectedModel,
		capabilities: Parameters<typeof resolveLoadout>[1],
	): Promise<void> {
		try {
			if (job.cancelRequested) {
				await this.finish(job, { kind: "cancelled", message: CANCELLED_MESSAGE });
				return;
			}
			if (!snapshot.parentSessionFile) {
				throw new Error("The primary session file is unavailable, so a worker fork cannot be created.");
			}
			const loadout = await this.deps.resolveLoadout(input.access, capabilities, snapshot, snapshot.inheritedTools);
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

			const handle = this.deps.adapter.launch({
				cwd: snapshot.cwd, agentDir: snapshot.agentDir, sessionDir: snapshot.sessionDir, sessionFile: fork.sessionFile,
				projectTrusted: snapshot.projectTrusted, loadout, thinking: model.thinking, provider: model.provider,
				modelId: model.id, task: input.task,
			}, {
				onActivity: (update) => this.setActivity(job, update),
				onUnexpectedExit: (outcome) => this.publishCrash(job, outcome),
				onCleanupIndeterminate: (message) => {
					job.cleanupIndeterminate = true;
					job.state = "cancelling";
					job.stopReminder?.();
					this.setActivity(job, { phase: "stopping" });
					this.deps.notifyWarning?.(message);
					job.crashPublication ??= this.publishResult(job, { kind: "failed", message }, false);
					void job.crashPublication.finally(job.resolveTerminal);
					this.refreshWidget();
				},
			});
			job.handle = handle;
			if (!job.stopReminder) this.scheduleReminder(job, fork.sessionFile, 1);
			if (job.cancelRequested) void handle.cancel().catch(() => undefined);
			const outcome = await handle.done;
			await this.finish(job, outcome);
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

	private scheduleReminder(job: Job, sessionFile: string, interval: number): void {
		const period = this.deps.catalog.longRunningReminderMinutes * 60_000;
		if (!period || job.cancelRequested || job.finished || job.crashPublication) return;
		const remaining = job.startedMono + interval * period - this.deps.nowMono();
		const arm = this.deps.armReminder ?? ((callback, delay) => {
			const timer = setTimeout(callback, delay);
			timer.unref?.();
			return () => clearTimeout(timer);
		});
		job.stopReminder = arm(() => {
			job.stopReminder = undefined;
			if (job.cancelRequested || job.finished || job.crashPublication || job.generation !== this.generation) return;
			const elapsed = this.deps.nowMono() - job.startedMono;
			if (elapsed >= interval * period) {
				try { this.deps.sendReminder?.(`“${job.name}” has been running for ${formatElapsed(elapsed)}. Worker session: ${sessionFile}. If needed, skim recent activity for signs of progress, loops, or blockers.`); } catch { /* reminder is best effort */ }
			}
			this.scheduleReminder(job, sessionFile, Math.max(interval, Math.floor(elapsed / period) + 1));
		}, Math.max(1, Math.min(remaining, 2_147_483_647)));
	}

	private publishCrash(job: Job, outcome: { kind: "failed"; message: string }): void {
		if (job.finished || job.cancelRequested || job.crashPublication) return;
		job.state = "cancelling";
		job.stopReminder?.();
		job.crashRuntime = formatElapsed(this.deps.nowMono() - job.startedMono);
		job.crashPublication = this.publishResult(job, outcome, false);
		this.setActivity(job, { phase: "stopping" });
	}

	private async finish(job: Job, outcome: WorkerOutcome): Promise<void> {
		if (job.finished) return;
		job.finished = true;
		job.stopReminder?.();
		this.disarmLaunch(job);
		this.cancelToolReveal(job);
		if (job.crashPublication) {
			// `done` now confirms cleanup. Do not write or announce a second result.
			job.finishedRuntime = job.crashRuntime;
			if (this.isVisible(job) && (this.saving.has(job.jobId) || this.pending.has(job.jobId))) this.finishedRows.set(job.jobId, job);
			this.releaseSlot(job);
			try { await job.crashPublication; }
			finally { job.resolveTerminal(); }
		} else {
			try { await this.publishResult(job, outcome, true); }
			finally { job.resolveTerminal(); }
		}
	}

	private releaseSlot(job: Job): void {
		this.active.delete(job.jobId);
		this.refreshWidget();
	}

	private isVisible(job: Job): boolean {
		return !job.silentCancel && job.generation === this.generation && !this.disposed;
	}

	/** Persist to the owner inbox before sending any notice. */
	private async publishResult(job: Job, outcome: WorkerOutcome, cleanupConfirmed: boolean): Promise<void> {
		const runtime = job.crashRuntime ?? formatElapsed(this.deps.nowMono() - job.startedMono);
		this.saving.set(job.jobId, job);
		if (cleanupConfirmed) {
			job.finishedRuntime = runtime;
			if (this.isVisible(job)) this.finishedRows.set(job.jobId, job);
			this.releaseSlot(job);
		}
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
		this.saving.delete(job.jobId);
		if (!persisted) {
			this.finishedRows.delete(job.jobId);
			this.refreshWidget();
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
		if (this.isVisible(job)) {
			const entry: PendingCompletion = { notice: { jobId: job.jobId, name: job.name, outcome: resultOutcome, runtime }, nudged: false };
			this.pending.set(job.jobId, entry);
			if (this.escapeBatch) {
				this.escapeBatch.add(job.jobId);
				this.held.add(job.jobId);
			} else this.deliver(entry);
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
				model: job.model,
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
		if (this.saving.has(jobId) || (job && !this.terminalJobs.has(jobId))) {
			throw new ToolError(
				"result_not_ready",
				`Subagent ${jobId} does not have a saved result yet. Collect it after the completion notice.`,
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
			const wasScheduled = job.activity.phase === "scheduled";
			job.state = "cancelling";
			job.cancelRequested = true;
			job.stopReminder?.();
			this.disarmLaunch(job);
			this.setActivity(job, { phase: "stopping" }, true);
			this.refreshWidget();
			if (wasScheduled && !job.handle && !job.finished) {
				void this.finish(job, { kind: "cancelled", message: CANCELLED_MESSAGE });
			} else if (job.handle) {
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
		this.finishedRows.clear();
		this.pending.clear();
		this.held.clear();
		this.escapeBatch = undefined;
		this.refreshWidget();
		try {
			this.deps.onGenerationInvalidated?.();
		} catch {
			/* observer must not break teardown */
		}
		const jobs = [...new Set([...this.active.values(), ...this.saving.values()])];
		for (const job of jobs) {
			const wasScheduled = job.activity.phase === "scheduled";
			job.silentCancel = true;
			job.stopReminder?.();
			this.disarmLaunch(job);
			job.cancelRequested = true;
			job.state = "cancelling";
			this.setActivity(job, { phase: "stopping" }, true);
			if (wasScheduled && !job.handle && !job.finished) {
				void this.finish(job, { kind: "cancelled", message: CANCELLED_MESSAGE });
			}
		}
		await Promise.all(
			jobs.map(async (job) => {
				const settled = (async () => {
					try {
						if (!job.finished) await job.handle?.cancel();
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
				if (result === "timeout" && this.active.has(job.jobId)) {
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
			const jobs = [...this.active.values(), ...this.finishedRows.values()].filter((job) => job.generation === this.generation).map((job) =>
				job.widgetActivityOverride ? { ...job, activity: job.widgetActivityOverride } : job,
			);
			this.deps.onStatusChange(formatStatusWidget(jobs, this.deps.nowMono(), this.deps.styleFinishedRow));
		} catch {
			/* widget is best effort */
		}
		const observing = [...this.active.values()].some((job) => !job.cleanupIndeterminate && job.generation === this.generation);
		if (observing && !this.widgetTimer) {
			this.widgetTimer = setInterval(() => this.refreshWidget(), this.deps.widgetIntervalMs);
			this.widgetTimer.unref?.();
		} else if (!observing) {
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
