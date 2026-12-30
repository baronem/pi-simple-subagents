import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveLoadout } from "../src/worker-loadout.ts";
import { InboxStore } from "../src/inbox.ts";
import { formatStatusWidget } from "../src/status-widget.ts";
import { Supervisor, selectCapabilities, type DispatchSnapshot } from "../src/supervisor.ts";
import { CANCELLED_MESSAGE, type WorkerAdapter, type WorkerCallbacks, type WorkerHandle, type WorkerLaunchSpec, type WorkerOutcome } from "../src/worker.ts";
import { ToolError, type Access, type Outcome } from "../src/types.ts";
import type { Capability, Catalog } from "../src/settings.ts";

class FakeHandle implements WorkerHandle {
	readonly pid = 424242;
	cancelCalls = 0;
	private resolveDone!: (outcome: WorkerOutcome) => void;
	readonly done: Promise<WorkerOutcome>;
	constructor(
		readonly callbacks: WorkerCallbacks,
		readonly spec: WorkerLaunchSpec,
		private readonly autoCancel: boolean,
	) {
		this.done = new Promise((resolve) => {
			this.resolveDone = resolve;
		});
	}
	cancelFinish(): void {
		this.resolveDone({ kind: "cancelled", message: CANCELLED_MESSAGE });
	}
	complete(text: string): void {
		this.resolveDone({ kind: "completed", text });
	}
	fail(message: string): void {
		this.resolveDone({ kind: "failed", message });
	}
	unexpectedExit(message: string): void {
		this.callbacks.onUnexpectedExit?.({ kind: "failed", message });
	}
	failUnavailable(message: string): void {
		this.resolveDone({ kind: "failed", message });
	}
	activity(phase: "tool" | "responding" | "waiting", tool?: string): void {
		this.callbacks.onActivity({ phase, tool });
	}
	cancel(): Promise<void> {
		this.cancelCalls++;
		this.callbacks.onActivity({ phase: "stopping" });
		if (this.autoCancel) this.resolveDone({ kind: "cancelled", message: CANCELLED_MESSAGE });
		return Promise.resolve();
	}
}

class FakeAdapter implements WorkerAdapter {
	handles: FakeHandle[] = [];
	autoCancel = true;
	failLaunch = false;
	unavailableModels = new Set<string>();
	onLaunch?: () => void;
	launch(spec: WorkerLaunchSpec, callbacks: WorkerCallbacks): WorkerHandle {
		if (this.failLaunch) throw new Error("spawn exploded");
		const handle = new FakeHandle(callbacks, spec, this.autoCancel);
		this.handles.push(handle);
		this.onLaunch?.();
		if (this.unavailableModels.has(spec.modelId)) {
			handle.failUnavailable(`Unknown provider "${spec.provider}"`);
		}
		return handle;
	}
}

interface FakeLaunchTimer {
	delayMs: number;
	dueAtMs: number;
	callback: () => void;
	disposed: boolean;
	fired: boolean;
}

function makeLaunchScheduler() {
	const timers: FakeLaunchTimer[] = [];
	let nowMs = 0;
	const arm = (callback: () => void, delayMs: number): (() => void) => {
		const timer: FakeLaunchTimer = { delayMs, dueAtMs: nowMs + delayMs, callback, disposed: false, fired: false };
		timers.push(timer);
		return () => {
			timer.disposed = true;
		};
	};
	const pending = () => timers.filter((timer) => !timer.disposed && !timer.fired);
	const fireNext = () => {
		const timer = pending()[0];
		assert.ok(timer, "expected a pending launch timer");
		timer.fired = true;
		timer.callback();
		return timer;
	};
	const advanceTo = (targetMs: number) => {
		assert.ok(targetMs >= nowMs, "fake launch clock cannot move backwards");
		nowMs = targetMs;
		for (;;) {
			const due = pending()
				.filter((timer) => timer.dueAtMs <= nowMs)
				.sort((a, b) => a.dueAtMs - b.dueAtMs || timers.indexOf(a) - timers.indexOf(b))[0];
			if (!due) break;
			due.fired = true;
			due.callback();
		}
		return nowMs;
	};
	const advanceBy = (ms: number) => advanceTo(nowMs + ms);
	return { timers, arm, pending, fireNext, advanceBy, advanceTo, now: () => nowMs };
}

interface Harness {
	dir: string;
	supervisor: Supervisor;
	adapter: FakeAdapter;
	inbox: InboxStore;
	notices: Array<{ jobId: string; name: string; outcome: Outcome; inboxAtNotice: string }>;
	nudges: number[];
	warnings: string[];
	widgetUpdates: Array<string[] | undefined>;
	loadoutCalls: Array<{ access: Access; capabilities: Capability[] }>;
	setMono(ms: number): void;
	snapshot(): DispatchSnapshot;
	waitForHandles(count: number): Promise<void>;
	waitForNotices(count: number): Promise<void>;
	flush(): Promise<void>;
}

async function flush(times = 10): Promise<void> {
	for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label = "condition"): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (await predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`timed out waiting for ${label}`);
}

async function makeHarness(options: {
	settingsGate?: Promise<void>; autoCancel?: boolean; cleanupConfirmTimeoutMs?: number;
	makeJobId?: () => string; failFork?: string; reminderMinutes?: number; maxActiveWorkers?: number;
	armReminder?: import("../src/supervisor.ts").SupervisorDeps["armReminder"];
	armLaunch?: import("../src/supervisor.ts").SupervisorDeps["armLaunch"];
	sendReminder?: (message: string) => void; inboxGate?: boolean; throwNudge?: boolean;
	capabilities?: Catalog["capabilities"];
} = {}): Promise<Harness> {
	const dir = await mkdtemp(join(tmpdir(), "pss-sup-"));
	const inbox = new InboxStore(join(dir, "inbox", "main.json"), { gateDir: options.inboxGate ? join(dir, "gate") : undefined });
	const adapter = new FakeAdapter();
	adapter.autoCancel = options.autoCancel ?? true;
	let mono = 1000;
	const notices: Harness["notices"] = [];
	const nudges: number[] = [];
	const warnings: string[] = [];
	const widgetUpdates: Harness["widgetUpdates"] = [];
	const loadoutCalls: Harness["loadoutCalls"] = [];
	const noticeWaiters: Array<{ count: number; resolve: () => void }> = [];
	const notifyNoticeWaiters = () => {
		for (let i = noticeWaiters.length - 1; i >= 0; i--) {
			if (notices.length >= noticeWaiters[i]!.count) {
				noticeWaiters[i]!.resolve();
				noticeWaiters.splice(i, 1);
			}
		}
	};
	const launchWaiters: Array<{ count: number; resolve: () => void }> = [];
	const notifyLaunchWaiters = () => {
		for (let i = launchWaiters.length - 1; i >= 0; i--) {
			if (adapter.handles.length >= launchWaiters[i]!.count) {
				launchWaiters[i]!.resolve();
				launchWaiters.splice(i, 1);
			}
		}
	};
	adapter.onLaunch = notifyLaunchWaiters;
	let jobCounter = 0;
	const supervisor = new Supervisor({
		inbox,
		adapter,
		createFork: ({ name }) => {
			if (name === options.failFork) throw new Error("fixture fork failed");
			return { sessionFile: join(dir, "worker.jsonl"), sessionId: "worker-session" };
		},
		catalog: { models: new Map([["quick", { provider: "prim", id: "main", thinking: "high", description: "fixture" }]]), capabilities: options.capabilities ?? new Map(), longRunningReminderMinutes: options.reminderMinutes ?? 0, maxActiveWorkers: options.maxActiveWorkers ?? 5 },
		armReminder: options.armReminder,
		armLaunch: options.armLaunch,
		sendReminder: options.sendReminder,
		resolveLoadout: async (...args) => {
			loadoutCalls.push({ access: args[0], capabilities: [...args[1]] });
			await options.settingsGate;
			return resolveLoadout(...args);
		},
		cleanupConfirmTimeoutMs: options.cleanupConfirmTimeoutMs ?? 8000,
		sendNotice: (notice) => {
			let inboxAtNotice = "";
			try {
				inboxAtNotice = readFileSync(inbox.filePath, "utf8");
			} catch {
				inboxAtNotice = "<missing>";
			}
			notices.push({ ...notice, inboxAtNotice });
			notifyNoticeWaiters();
		},
		sendNudge: () => {
			nudges.push(mono);
			if (options.throwNudge) throw new Error("fixture nudge failed");
		},
		onStatusChange: (rows) => widgetUpdates.push(rows),
		notifyWarning: (message) => warnings.push(message),
		nowMono: () => mono,
		nowWall: () => new Date(1700000000000 + mono),
		makeJobId: options.makeJobId ?? (() => `job${++jobCounter}`),
		widgetIntervalMs: 50,
	});
	return {
		dir,
		supervisor,
		adapter,
		inbox,
		notices,
		nudges,
		warnings,
		widgetUpdates,
		loadoutCalls,
		setMono: (ms) => {
			mono = ms;
		},
		snapshot: () => ({
			cwd: dir,
			agentDir: dir,
			sessionDir: dir,
			parentSessionFile: "/tmp/parent.jsonl",
			inheritedTools: [],
			branch: [],
			toolCallId: "call-1",
			projectTrusted: true,
		}),
		waitForHandles: (count) => {
			if (adapter.handles.length >= count) return Promise.resolve();
			return new Promise((resolve) => {
				launchWaiters.push({ count, resolve });
			});
		},
		waitForNotices: (count) => {
			if (notices.length >= count) return Promise.resolve();
			return new Promise((resolve) => {
				noticeWaiters.push({ count, resolve });
			});
		},
		flush,
	};
}

const startInput = { name: "Job", task: "do it", model: "quick", access: { read: ["**"] }, context: "fresh" as const };

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
	await assert.rejects(promise, (error: unknown) => {
		assert.ok(error instanceof ToolError);
		assert.equal(error.code, code);
		return true;
	});
}

function startOne(h: Harness, job: typeof startInput) {
	return h.supervisor.start([job], h.snapshot()).jobs[0]!;
}

test("a single-job start launches immediately without a stagger timer", async () => {
	const scheduler = makeLaunchScheduler();
	const h = await makeHarness({ armLaunch: scheduler.arm });
	try {
		const started = startOne(h, startInput);
		assert.deepEqual(started, { jobId: "job1", name: "Job", state: "running" });
		assert.equal(scheduler.timers.length, 0);
		await h.waitForHandles(1);
		assert.equal(h.adapter.handles[0]?.spec.task, startInput.task);
		const status = await h.supervisor.status();
		assert.equal(status.active[0]?.activity.phase, "starting");
		assert.deepEqual(status.capacity, { limit: 5, occupied: 1, available: 4 });
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("multi-job start reserves immediately and staggers later launches at 500 ms boundaries", async () => {
	const scheduler = makeLaunchScheduler();
	const h = await makeHarness({ armLaunch: scheduler.arm });
	try {
		const started = h.supervisor.start([
			{ ...startInput, name: "Job 0", task: "task 0" },
			{ ...startInput, name: "Job 1", task: "task 1" },
			{ ...startInput, name: "Job 2", task: "task 2" },
		], h.snapshot());
		assert.deepEqual(started.jobs.map((job) => [job.jobId, job.name, job.state]), [
			["job1", "Job 0", "running"],
			["job2", "Job 1", "running"],
			["job3", "Job 2", "running"],
		]);
		assert.deepEqual(scheduler.timers.map((timer) => timer.delayMs), [500, 1000]);
		assert.equal(scheduler.pending().length, 2);
		const initial = await h.supervisor.status();
		assert.deepEqual(initial.capacity, { limit: 5, occupied: 3, available: 2 });
		assert.deepEqual(initial.active.map((job) => job.activity.phase), ["starting", "scheduled", "scheduled"]);
		assert.deepEqual(h.widgetUpdates.at(-1), [
			"○ [quick] Job 0 · starting · 0s / 0s",
			"○ [quick] Job 1 · scheduled · 0s / 0s",
			"○ [quick] Job 2 · scheduled · 0s / 0s",
		]);

		await h.waitForHandles(1);
		assert.deepEqual(h.adapter.handles.map((handle) => handle.spec.task), ["task 0"]);

		h.setMono(1499);
		scheduler.advanceBy(499);
		assert.equal(scheduler.now(), 499);
		assert.deepEqual(h.adapter.handles.map((handle) => handle.spec.task), ["task 0"], "no launch before 500 ms");

		h.setMono(1500);
		scheduler.advanceBy(1);
		assert.equal(scheduler.now(), 500);
		const afterFirst = await h.supervisor.status();
		assert.deepEqual(afterFirst.active.map((job) => job.activity.phase), ["starting", "starting", "scheduled"]);
		assert.deepEqual(h.widgetUpdates.at(-1), [
			"○ [quick] Job 0 · starting · 0s / 0s",
			"○ [quick] Job 1 · starting · 0s / 0s",
			"○ [quick] Job 2 · scheduled · 0s / 0s",
		]);
		await h.waitForHandles(2);
		assert.deepEqual(h.adapter.handles.map((handle) => handle.spec.task), ["task 0", "task 1"]);

		h.setMono(1999);
		scheduler.advanceBy(499);
		assert.equal(scheduler.now(), 999);
		assert.deepEqual(h.adapter.handles.map((handle) => handle.spec.task), ["task 0", "task 1"], "no launch before 1000 ms");

		h.setMono(2000);
		scheduler.advanceBy(1);
		assert.equal(scheduler.now(), 1000);
		const afterSecond = await h.supervisor.status();
		assert.deepEqual(afterSecond.active.map((job) => job.activity.phase), ["starting", "starting", "starting"]);
		await h.waitForHandles(3);
		assert.deepEqual(h.adapter.handles.map((handle) => handle.spec.task), ["task 0", "task 1", "task 2"]);
		assert.equal(scheduler.pending().length, 0);

		h.setMono(3000);
		const thirdJob = (await h.supervisor.status()).active[2]!;
		assert.equal(thirdJob.activity.elapsedSeconds, 1, "activity clock starts when this job launch starts");
		assert.equal(thirdJob.elapsedSeconds, 2, "total elapsed remains admission-based");
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("a five-job batch uses offsets through two seconds and launches in input order", async () => {
	const scheduler = makeLaunchScheduler();
	const h = await makeHarness({ armLaunch: scheduler.arm });
	try {
		const started = h.supervisor.start(
			Array.from({ length: 5 }, (_, index) => ({ ...startInput, name: `Job ${index}`, task: `task ${index}` })),
			h.snapshot(),
		);
		assert.equal(started.jobs.length, 5);
		assert.deepEqual(scheduler.timers.map((timer) => timer.delayMs), [500, 1000, 1500, 2000]);
		await h.waitForHandles(1);
		for (let expected = 2; expected <= 5; expected++) {
			scheduler.fireNext();
			await h.waitForHandles(expected);
		}
		assert.deepEqual(
			h.adapter.handles.map((handle) => handle.spec.task),
			["task 0", "task 1", "task 2", "task 3", "task 4"],
		);
		assert.equal(scheduler.pending().length, 0);
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("independent start batches restart their own 500 ms offsets", async () => {
	const scheduler = makeLaunchScheduler();
	const h = await makeHarness({ armLaunch: scheduler.arm });
	try {
		const first = h.supervisor.start([
			{ ...startInput, name: "A0", task: "a0" },
			{ ...startInput, name: "A1", task: "a1" },
		], h.snapshot());
		assert.deepEqual(first.jobs.map((job) => job.jobId), ["job1", "job2"]);
		assert.deepEqual(scheduler.timers.map((timer) => timer.delayMs), [500]);
		await h.waitForHandles(1);

		const second = h.supervisor.start([
			{ ...startInput, name: "B0", task: "b0" },
			{ ...startInput, name: "B1", task: "b1" },
		], h.snapshot());
		assert.deepEqual(second.jobs.map((job) => job.jobId), ["job3", "job4"]);
		assert.deepEqual(scheduler.timers.map((timer) => timer.delayMs), [500, 500]);
		await h.waitForHandles(2);
		assert.deepEqual(h.adapter.handles.map((handle) => handle.spec.task), ["a0", "b0"]);

		scheduler.fireNext();
		await h.waitForHandles(3);
		assert.deepEqual(h.adapter.handles.map((handle) => handle.spec.task), ["a0", "b0", "a1"]);
		scheduler.fireNext();
		await h.waitForHandles(4);
		assert.deepEqual(h.adapter.handles.map((handle) => handle.spec.task), ["a0", "b0", "a1", "b1"]);
		assert.deepEqual((await h.supervisor.status()).capacity, { limit: 5, occupied: 4, available: 1 });
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("cancelling a scheduled job clears its timer and settles without launching", async () => {
	const scheduler = makeLaunchScheduler();
	const h = await makeHarness({ armLaunch: scheduler.arm });
	try {
		const { jobs: [running, scheduled] } = h.supervisor.start([
			{ ...startInput, name: "Running", task: "running task" },
			{ ...startInput, name: "Scheduled", task: "scheduled task" },
		], h.snapshot());
		assert.ok(running && scheduled);
		assert.deepEqual(scheduler.timers.map((timer) => timer.delayMs), [500]);
		await h.waitForHandles(1);
		const discardedCallback = scheduler.timers[0]!.callback;

		const cancelled = await h.supervisor.cancel(scheduled.jobId);
		assert.deepEqual(cancelled, { jobId: scheduled.jobId, name: "Scheduled", state: "cancelling" });
		assert.equal(scheduler.timers[0]?.disposed, true, "cancel clears the pending launch timer");
		assert.equal(scheduler.pending().length, 0);
		await h.waitForNotices(1);

		const result = await h.supervisor.result(scheduled.jobId);
		assert.equal(result.outcome, "cancelled");
		assert.deepEqual(h.adapter.handles.map((handle) => handle.spec.task), ["running task"]);
		const status = await h.supervisor.status();
		assert.deepEqual(status.active.map((job) => job.jobId), [running.jobId]);
		assert.deepEqual(status.capacity, { limit: 5, occupied: 1, available: 4 });

		scheduler.advanceBy(1000);
		assert.deepEqual(h.adapter.handles.map((handle) => handle.spec.task), ["running task"]);
		// The fake scheduler correctly skips disposed timers; invoking the
		// captured callback directly separately proves the supervisor's guard.
		discardedCallback();
		await h.flush();
		assert.deepEqual(h.adapter.handles.map((handle) => handle.spec.task), ["running task"]);
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

for (const mode of ["tree", "shutdown"] as const) {
	test(`silent teardown (${mode}) settles deferred jobs without firing launch timers`, async () => {
		const scheduler = makeLaunchScheduler();
		const h = await makeHarness({ armLaunch: scheduler.arm });
		try {
			const jobs = h.supervisor.start([
				{ ...startInput, name: "Running", task: "running task" },
				{ ...startInput, name: "Later", task: "later task" },
				{ ...startInput, name: "Last", task: "last task" },
			], h.snapshot()).jobs;
			assert.deepEqual(scheduler.timers.map((timer) => timer.delayMs), [500, 1000]);
			await h.waitForHandles(1);

			if (mode === "tree") await h.supervisor.handleSessionTree();
			else await h.supervisor.shutdown();

			scheduler.advanceBy(2000);
			assert.deepEqual(scheduler.pending(), []);
			assert.ok(scheduler.timers.every((timer) => timer.disposed));
			assert.deepEqual(h.adapter.handles.map((handle) => handle.spec.task), ["running task"]);
			for (const job of jobs) {
				assert.equal((await h.supervisor.result(job.jobId)).outcome, "cancelled");
			}
			await h.flush();
			assert.equal(h.notices.length, 0, "silent teardown sends no completion notices");
			assert.deepEqual((await h.supervisor.status()).capacity, { limit: 5, occupied: 0, available: 5 });
		} finally {
			await h.supervisor.shutdown().catch(() => undefined);
			await rm(h.dir, { recursive: true, force: true });
		}
	});
}

test("capacity is reserved synchronously: a sixth simultaneous start is at_capacity with no job", async () => {
	const scheduler = makeLaunchScheduler();
	const h = await makeHarness({ armLaunch: scheduler.arm });
	try {
		const results: Array<{ ok: boolean; code?: string }> = [];
		for (let i = 0; i < 7; i++) {
			try {
				startOne(h, { ...startInput, name: `J${i}` });
				results.push({ ok: true });
			} catch (error) {
				assert.ok(error instanceof ToolError);
				results.push({ ok: false, code: error.code });
			}
		}
		assert.deepEqual(
			results.map((r) => r.ok),
			[true, true, true, true, true, false, false],
		);
		assert.equal(results[5]?.code, "at_capacity");
		const status = await h.supervisor.status();
		assert.deepEqual(status.capacity, { limit: 5, occupied: 5, available: 0 });
		assert.equal(status.active.length, 5);
		assert.equal(scheduler.timers.length, 0, "single-job starts never schedule a stagger timer");
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("batch admission does not reserve a prefix; successful admission reserves every slot synchronously", async (t) => {
	let release!: () => void;
	const settingsGate = new Promise<void>((resolve) => { release = resolve; });
	const scheduler = makeLaunchScheduler();
	const h = await makeHarness({ settingsGate, armLaunch: scheduler.arm });
	t.after(async () => { release(); await h.supervisor.shutdown(); await rm(h.dir, { recursive: true, force: true }); });
	const jobs = Array.from({ length: 3 }, (_, i) => ({ ...startInput, name: `Job ${i}` }));
	const start = (entries: typeof jobs) => h.supervisor.start(entries, h.snapshot());
	start(jobs);
	const updates = h.widgetUpdates.length;
	assert.throws(() => start(jobs), { code: "at_capacity", message: /2 available/ });
	assert.equal(h.widgetUpdates.length, updates);
	assert.equal(scheduler.timers.length, 2, "only the admitted batch schedules later launches");
	assert.equal((await h.supervisor.status()).capacity.occupied, 3);
	const accepted = start(jobs.slice(1));
	assert.deepEqual(accepted.jobs.map((j) => j.name), ["Job 1", "Job 2"]);
	assert.deepEqual(scheduler.timers.map((timer) => timer.delayMs), [500, 1000, 500]);
	assert.throws(() => start(jobs.slice(0, 1)), { code: "at_capacity" });
	assert.equal(scheduler.timers.length, 3, "rejected starts do not schedule launches");
	assert.equal((await h.supervisor.status()).capacity.occupied, 5);
	assert.equal(h.adapter.handles.length, 0);
	release();
	while (scheduler.pending().length > 0) scheduler.fireNext();
	await h.waitForHandles(5);
});

test("batch ID collision retries locally; exhausted allocation leaves no partial admission", async (t) => {
	for (const exhausted of [false, true]) {
		const ids = ["first", "first", ...(exhausted ? [] : ["second"])];
		const scheduler = makeLaunchScheduler();
		const h = await makeHarness({ makeJobId: () => ids.shift() ?? "first", armLaunch: scheduler.arm });
		t.after(async () => { await h.supervisor.shutdown(); await rm(h.dir, { recursive: true, force: true }); });
		const start = () => h.supervisor.start([startInput, startInput], h.snapshot());
		if (exhausted) {
			assert.throws(start, { code: "invalid_input", message: /unique job ID/ });
			await h.flush();
			assert.equal((await h.supervisor.status()).capacity.occupied, 0);
			assert.equal(h.widgetUpdates.length, 0);
			assert.equal(h.adapter.handles.length, 0);
			assert.equal(h.notices.length, 0);
			assert.equal(scheduler.timers.length, 0, "rejected batch schedules no stagger timers");
		} else {
			assert.deepEqual(start().jobs.map((job) => job.jobId), ["first", "second"]);
			assert.deepEqual(scheduler.timers.map((timer) => timer.delayMs), [500]);
		}
	}
});

test("one accepted job's fork failure does not interrupt its sibling", async (t) => {
	const scheduler = makeLaunchScheduler();
	const h = await makeHarness({ failFork: "broken", armLaunch: scheduler.arm });
	t.after(async () => { await h.supervisor.shutdown(); await rm(h.dir, { recursive: true, force: true }); });
	const { jobs: [broken, sibling] } = h.supervisor.start([{ ...startInput, name: "broken" }, startInput], h.snapshot());
	assert.ok(broken && sibling);
	assert.equal(broken.state, "running");
	assert.deepEqual(scheduler.timers.map((timer) => timer.delayMs), [500]);
	await h.waitForNotices(1);
	assert.equal(h.adapter.handles.length, 0, "scheduled sibling waits for its launch boundary");
	const failed = await h.supervisor.result(broken.jobId);
	assert.equal(failed.outcome, "failed");
	assert.match(failed.message, /fixture fork failed/);
	scheduler.fireNext();
	await h.waitForHandles(1);
	h.adapter.handles[0]!.complete("sibling finished");
	await h.waitForNotices(2);
	assert.equal((await h.supervisor.result(sibling.jobId)).outcome, "completed");
});

test("status activity, result_not_ready, idempotent cancel, terminal cancel, re-read", async () => {
	const h = await makeHarness({ autoCancel: false });
	try {
		const started = startOne(h, startInput);
		assert.equal(started.state, "running");
		await waitFor(() => h.adapter.handles.length === 1, "worker launch");
		const handle = h.adapter.handles[0]!;

		h.setMono(9000);
		handle.activity("responding");
		assert.deepEqual(h.widgetUpdates.at(-1), ["○ [quick] Job · thinking · 0s / 8s"]);
		assert.equal((await h.supervisor.status()).active[0]?.activity.phase, "responding");
		handle.activity("tool", "read");
		let status = await h.supervisor.status();
		assert.equal(status.active[0]?.activity.phase, "tool");
		assert.equal(status.active[0]?.activity.tool, "read");
		assert.equal(status.active[0]?.activity.elapsedSeconds, 0);
		assert.equal(status.active[0]?.elapsedSeconds, 8);
		h.setMono(14000);
		status = await h.supervisor.status();
		assert.equal(status.active[0]?.activity.elapsedSeconds, 5);
		await waitFor(() => h.widgetUpdates.at(-1)?.[0] === "○ [quick] Job · read · 5s / 13s", "widget timer refresh");

		await expectCode(h.supervisor.result(started.jobId), "result_not_ready");

		const cancelled = await h.supervisor.cancel(started.jobId);
		assert.deepEqual(cancelled, { jobId: started.jobId, name: "Job", state: "cancelling" });
		// Cancelling still occupies the slot until the worker stops.
		status = await h.supervisor.status();
		assert.equal(status.capacity.occupied, 1);
		assert.equal(status.active[0]?.state, "cancelling");
		assert.equal(status.active[0]?.activity.phase, "stopping");

		const again = await h.supervisor.cancel(started.jobId);
		assert.equal(again.state, "cancelling");
		assert.equal(handle.cancelCalls, 1, "repeated cancel must not request another stop");

		handle.cancelFinish();
		await waitFor(async () => (await h.supervisor.status()).capacity.occupied === 0, "slot freed");
		await waitFor(() => h.notices.some((notice) => notice.jobId === started.jobId));
		assert.deepEqual(h.widgetUpdates.at(-1), ["○ [quick] Job · finished · 13s total"]);
		h.supervisor.acknowledge(started.jobId);
		assert.equal(h.widgetUpdates.at(-1), undefined, "acknowledgement clears the widget");
		const result = await h.supervisor.result(started.jobId);
		assert.equal(result.outcome, "cancelled");
		assert.deepEqual(await h.supervisor.result(started.jobId), result, "repeat read returns the same message");

		const terminalCancel = await h.supervisor.cancel(started.jobId);
		assert.equal(terminalCancel.state, "cancelled");
		assert.equal(handle.cancelCalls, 1);
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("completion persists to the inbox before the notice is sent", async () => {
	const h = await makeHarness();
	try {
		const started = startOne(h, startInput);
		await waitFor(() => h.adapter.handles.length === 1, "worker launch");
		h.adapter.handles[0]!.complete("all done");
		await waitFor(() => h.notices.length === 1, "notice");
		assert.equal(h.notices[0]?.outcome, "completed");
		const inboxAtNotice = JSON.parse(h.notices[0]!.inboxAtNotice) as Record<string, { read: boolean; message: string }>;
		assert.equal(inboxAtNotice[started.jobId]?.message, "all done");
		assert.equal(inboxAtNotice[started.jobId]?.read, false);

		const status = await h.supervisor.status();
		assert.deepEqual(status.unread, [{ jobId: started.jobId, name: "Job", outcome: "completed" }]);
		const result = await h.supervisor.result(started.jobId);
		assert.equal(result.message, "all done");
		assert.deepEqual((await h.supervisor.status()).unread, []);
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("a crash result is readable at capacity and confirmed cleanup only releases its slot", async () => {
	const h = await makeHarness();
	try {
		const crashed = startOne(h, { ...startInput, name: "Crashed" });
		const running = startOne(h, startInput);
		for (let i = 0; i < 3; i++) startOne(h, startInput);
		await waitFor(() => h.adapter.handles.length === 5, "worker launches");
		const handle = h.adapter.handles[0]!;
		const message = "Worker exited unexpectedly; inspect its saved session fork.";
		handle.unexpectedExit(message);
		await waitFor(() => h.notices.length === 1, "crash notice while cleanup is pending");
		const [notice] = h.notices;
		assert.equal(notice!.jobId, crashed.jobId);
		assert.equal(notice!.outcome, "failed");
		const saved = JSON.parse(notice!.inboxAtNotice)[crashed.jobId];
		assert.equal(saved.message, message);
		assert.equal(saved.read, false);
		assert.ok(h.widgetUpdates.at(-1)?.some((row) => row.includes("Crashed · stopping")), "crashed job remains represented by its active row");
		assert.ok(!h.widgetUpdates.at(-1)?.some((row) => row.includes("Crashed · finished")), "active crashed job is not duplicated in the completion section");

		handle.activity("responding"); // Buffered activity must not hide cleanup.
		const status = await h.supervisor.status();
		assert.deepEqual(status.capacity, { limit: 5, occupied: 5, available: 0 });
		const active = status.active.find((job) => job.jobId === crashed.jobId);
		assert.equal(active?.state, "cancelling");
		assert.equal(active?.activity.phase, "stopping");
		assert.deepEqual(status.unread, [{ jobId: crashed.jobId, name: crashed.name, outcome: "failed" }]);
		assert.throws(() => startOne(h, startInput), { code: "at_capacity" });
		await expectCode(h.supervisor.result(running.jobId), "result_not_ready");

		const result = await h.supervisor.result(crashed.jobId);
		assert.equal(result.outcome, "failed");
		assert.equal(result.message, message);
		assert.deepEqual(await h.supervisor.result(crashed.jobId), result);
		assert.deepEqual((await h.supervisor.status()).unread, []);
		assert.equal((await h.supervisor.cancel(crashed.jobId)).state, "cancelling");
		assert.equal(handle.cancelCalls, 0);

		h.setMono(9000);
		handle.fail("cleanup confirmation must not replace the published failure");
		await waitFor(async () => (await h.supervisor.status()).capacity.occupied === 4, "slot freed after confirmation");
		assert.deepEqual(await h.inbox.readAll(), { [crashed.jobId]: { ...saved, read: true } });
		assert.deepEqual(await h.supervisor.result(crashed.jobId), result);
		assert.equal((await h.supervisor.cancel(crashed.jobId)).state, "failed");
		assert.equal(h.notices.length, 1);
		assert.ok(h.widgetUpdates.at(-1)?.some((row) => row.includes("Crashed · finished · 0s total")), "releasing the crash slot exposes its still-pending notice");
		h.supervisor.acknowledge(crashed.jobId);
		assert.ok(!h.widgetUpdates.at(-1)?.some((row) => row.includes("Crashed · finished")));
	} finally {
		await h.supervisor.shutdown();
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("startup failure after acceptance is a readable failed inbox outcome (successful read)", async () => {
	const h = await makeHarness();
	h.adapter.failLaunch = true;
	try {
		const started = startOne(h, startInput);
		await waitFor(async () => (await h.inbox.readAll())[started.jobId] !== undefined, "failed inbox record");
		const result = await h.supervisor.result(started.jobId);
		assert.equal(result.outcome, "failed");
		assert.match(result.message, /spawn exploded/);
		assert.equal(h.notices.length, 1);
		assert.equal(h.notices[0]?.outcome, "failed");
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("unknown jobs are rejected, including ids owned by another session", async () => {
	const a = await makeHarness();
	const b = await makeHarness();
	try {
		const started = startOne(a, startInput);
		await expectCode(b.supervisor.result(started.jobId), "unknown_job");
		await expectCode(b.supervisor.cancel(started.jobId), "unknown_job");
		await expectCode(a.supervisor.result("does-not-exist"), "unknown_job");
	} finally {
		await a.supervisor.shutdown().catch(() => undefined);
		await b.supervisor.shutdown().catch(() => undefined);
		await rm(a.dir, { recursive: true, force: true });
		await rm(b.dir, { recursive: true, force: true });
	}
});

test("committed /tree navigation cancels silently: record saved, no notice (finish-vs-switch race)", async () => {
	const h = await makeHarness({ autoCancel: false });
	try {
		const started = startOne(h, startInput);
		await waitFor(() => h.adapter.handles.length === 1, "worker launch");
		const treePromise = h.supervisor.handleSessionTree();
		await flush();
		// Worker finishes naturally just after navigation invalidated its owner.
		h.adapter.handles[0]!.complete("beat the switch");
		await treePromise;
		const record = (await h.inbox.readAll())[started.jobId];
		assert.equal(record?.outcome, "completed");
		assert.equal(record?.read, false);
		assert.equal(h.notices.length, 0, "no notice may wake the replacement branch");
		const result = await h.supervisor.result(started.jobId);
		assert.equal(result.message, "beat the switch");
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("gated inbox publication during session switch persists once and sends no stale notice", async () => {
	const h = await makeHarness({ autoCancel: false, inboxGate: true });
	const gateDir = join(h.dir, "gate");
	let gateJobId: string | undefined;
	try {
		const started = startOne(h, startInput);
		gateJobId = started.jobId;
		await waitFor(() => h.adapter.handles.length === 1, "worker launch");
		h.adapter.handles[0]!.complete("published during switch");
		const written = join(gateDir, `written-${started.jobId}`);
		await waitFor(() => {
			try {
				readFileSync(written);
				return true;
			} catch {
				return false;
			}
		}, "gated inbox write signal");

		// The record is durable, but the finishing worker has not returned from put().
		const durable = await h.inbox.readAll();
		assert.equal(durable[started.jobId]?.outcome, "completed");
		assert.equal(durable[started.jobId]?.read, false);
		assert.equal(h.notices.length, 0);
		assert.equal(h.widgetUpdates.at(-1), undefined, "pending completion row waits until publication returns");

		const switching = h.supervisor.handleSessionTree();
		await h.flush();
		await writeFile(join(gateDir, `release-${started.jobId}`), "1");
		gateJobId = undefined;
		await switching;

		const saved = await h.inbox.readAll();
		assert.deepEqual(Object.keys(saved), [started.jobId]);
		assert.equal(saved[started.jobId]?.outcome, "completed");
		assert.equal(saved[started.jobId]?.read, false);
		assert.equal(h.notices.length, 0, "replacement branch must not receive the outgoing notice");
		assert.equal((await h.supervisor.status()).capacity.occupied, 0);
		assert.deepEqual(h.widgetUpdates.at(-1), undefined);
		const result = await h.supervisor.result(started.jobId);
		assert.equal(result.message, "published during switch");
		assert.equal(h.notices.length, 0);
	} finally {
		if (gateJobId) await writeFile(join(gateDir, `release-${gateJobId}`), "1").catch(() => undefined);
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("cancel during startup (before a worker handle exists) still terminates as cancelled", async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const h = await makeHarness({ settingsGate: gate });
	try {
		const started = startOne(h, startInput);
		const cancelled = await h.supervisor.cancel(started.jobId);
		assert.equal(cancelled.state, "cancelling");
		release();
		await waitFor(async () => (await h.inbox.readAll())[started.jobId] !== undefined, "cancelled inbox record");
		assert.equal(h.adapter.handles.length, 0, "worker must never launch after a startup cancel");
		const result = await h.supervisor.result(started.jobId);
		assert.equal(result.outcome, "cancelled");
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("malformed inbox: slot is freed, file preserved, reads report inbox_unavailable", async () => {
	const h = await makeHarness();
	try {
		await mkdir(join(h.dir, "inbox"), { recursive: true });
		await writeFile(h.inbox.filePath, "{broken", "utf8");
		const started = startOne(h, startInput);
		await waitFor(() => h.adapter.handles.length === 1, "worker launch");
		h.adapter.handles[0]!.complete("lost");
		await waitFor(() => h.warnings.length > 0, "storage warning");
		assert.equal(readFileSync(h.inbox.filePath, "utf8"), "{broken");
		assert.equal(h.notices.length, 0);
		await expectCode(h.supervisor.result(started.jobId), "inbox_unavailable");
		await expectCode(h.supervisor.status(), "inbox_unavailable");
		// Slot was freed despite the failed write: a new start is accepted.
		const second = startOne(h, startInput);
		assert.ok(second.jobId);
		h.adapter.handles[1]?.complete("second");
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("crash inbox write failure warns without announcing or releasing the slot", async () => {
	const h = await makeHarness();
	try {
		await mkdir(join(h.dir, "inbox"), { recursive: true });
		await writeFile(h.inbox.filePath, "{broken", "utf8");
		const { jobId } = startOne(h, startInput);
		await waitFor(() => h.adapter.handles.length === 1, "worker launch");
		const handle = h.adapter.handles[0]!;
		handle.unexpectedExit("crash");
		await waitFor(() => h.warnings.length === 1, "storage warning before cleanup");
		assert.equal(readFileSync(h.inbox.filePath, "utf8"), "{broken");
		assert.equal(h.notices.length, 0);
		await rm(h.inbox.filePath);
		await expectCode(h.supervisor.result(jobId), "inbox_unavailable");
		assert.equal((await h.supervisor.status()).capacity.occupied, 1);

		handle.fail("cleanup confirmed");
		await waitFor(async () => (await h.supervisor.status()).capacity.occupied === 0, "slot freed");
		await expectCode(h.supervisor.result(jobId), "inbox_unavailable");
		assert.equal(h.warnings.length, 1);
		assert.equal(h.notices.length, 0);
	} finally {
		await h.supervisor.shutdown();
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("widget hides brief tools, reveals sustained tools, and resets the thinking clock", async (t) => {
	const h = await makeHarness();
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	try {
		const { jobId } = startOne(h, startInput);
		await h.flush();
		const handle = h.adapter.handles[0]!;
		let mono = 1000;
		const advance = (ms: number) => {
			h.setMono(mono += ms);
			t.mock.timers.tick(ms);
		};
		const row = (activity: string) => assert.deepEqual(h.widgetUpdates.at(-1), [`○ [quick] Job · ${activity}`]);

		advance(1000);
		handle.activity("responding");
		advance(2100);
		handle.activity("tool", "read");
		row("thinking · 2s / 3s");
		const status = await h.supervisor.status();
		assert.equal(status.active[0]?.activity.tool, "read", "model status sees the tool immediately");
		advance(100);
		handle.activity("responding");
		row("thinking · 0s / 3s");
		advance(1200);
		row("thinking · 1s / 4s");

		handle.activity("tool", "grep");
		advance(125);
		handle.activity("tool", "bash");
		advance(249); // Includes grep's obsolete deadline, but not bash's.
		row("thinking · 1s / 4s");
		advance(1);
		row("bash · 0s / 4s");
		advance(800);
		row("bash · 1s / 5s");

		handle.activity("tool", "write");
		await h.supervisor.cancel(jobId);
		await h.waitForNotices(1);
		row("finished · 5s total");
		await h.supervisor.shutdown();
		assert.equal(h.widgetUpdates.at(-1), undefined);
		const updates = h.widgetUpdates.length;
		advance(250);
		assert.equal(h.widgetUpdates.length, updates, "no delayed refresh after teardown");
		assert.ok(!h.widgetUpdates.flat().some((line) => / · (read|grep|write) · /.test(line ?? "")));
	} finally {
		await h.supervisor.shutdown();
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("widget formats active rows with activity and total elapsed in admission order", () => {
	const fortyChars = "a".repeat(39) + "😀";
	const rows = formatStatusWidget(
		[
			{
				model: "edit", inherited: false,
				name: "Fix crash worker result",
				startedMono: 1000,
				activity: { phase: "responding", startedMono: 101000 },
			},
			{
				model: "scout", inherited: false,
				name: fortyChars,
				startedMono: 90000,
				activity: { phase: "tool", tool: "grep", startedMono: 96000 },
			},
			{
				model: "full", inherited: true,
				name: fortyChars + "b",
				startedMono: 101000,
				activity: { phase: "waiting", startedMono: 104000 },
			},
		],
		[],
		104900,
	);
	assert.deepEqual(rows, [
		"○ [edit] Fix crash worker result · thinking · 3s / 1m43s",
		`○ [scout] ${fortyChars} · grep · 8s / 14s`,
		`● [full] ${"a".repeat(35)}… · waiting · 0s / 3s`,
	]);
	assert.equal(formatStatusWidget([], [], 104900), undefined);
});

test("widget caps active rows, summarizes overflow, and orders pending completions independently", () => {
	const active = (count: number) => Array.from({ length: count }, (_, index) => ({
		model: index % 2 ? "quick" : "deep",
		inherited: index % 2 === 1,
		name: `Active ${index + 1}`,
		startedMono: 1000 + index * 1000,
		activity: { phase: "responding" as const, startedMono: 104000 },
	}));
	const pending = (count: number) => Array.from({ length: count }, (_, index) => ({
		model: "quick", inherited: index % 2 === 1,
		name: `Done ${index + 1}`,
		runtime: `${index + 1}s`,
	}));

	assert.deepEqual(formatStatusWidget(active(5), [], 104900), [
		"○ [deep] Active 1 · thinking · 0s / 1m43s",
		"● [quick] Active 2 · thinking · 0s / 1m42s",
		"○ [deep] Active 3 · thinking · 0s / 1m41s",
		"● [quick] Active 4 · thinking · 0s / 1m40s",
		"○ [deep] Active 5 · thinking · 0s / 1m39s",
	]);
	assert.deepEqual(formatStatusWidget(active(6), pending(1), 104900), [
		"○ [deep] Active 1 · thinking · 0s / 1m43s",
		"● [quick] Active 2 · thinking · 0s / 1m42s",
		"○ [deep] Active 3 · thinking · 0s / 1m41s",
		"● [quick] Active 4 · thinking · 0s / 1m40s",
		"↳ 2 more active (4/6 shown)",
		"○ [quick] Done 1 · finished · 1s total",
	]);
	const many = formatStatusWidget(active(20), pending(4), 104900);
	assert.equal(many?.length, 6);
	assert.deepEqual(many?.slice(0, 4), [
		"○ [deep] Active 1 · thinking · 0s / 1m43s",
		"● [quick] Active 2 · thinking · 0s / 1m42s",
		"○ [deep] Active 3 · thinking · 0s / 1m41s",
		"● [quick] Active 4 · thinking · 0s / 1m40s",
	]);
	assert.deepEqual(many?.slice(4), ["↳ 16 more active (4/20 shown)", "↳ 4 finished · notices pending"]);
	assert.deepEqual(formatStatusWidget([], pending(3), 104900), ["↳ 3 finished · notices pending"]);
});

test("widget styling hook colors only completion rows and leaves plain formatting unchanged", () => {
	const active = [{
		model: "edit", inherited: false,
		name: "Active",
		startedMono: 1000,
		activity: { phase: "responding" as const, startedMono: 101000 },
	}];
	const one = [{ model: "scout", inherited: false, name: "Done", runtime: "5s" }];
	const many = [
		{ model: "scout", inherited: false, name: "Done", runtime: "5s" },
		{ model: "edit", inherited: true, name: "Also done", runtime: "6s" },
	];
	const styleFinishedRow = (row: string) => `\x1b[38;2;80;87;91m${row}\x1b[39m`;
	assert.deepEqual(formatStatusWidget(active, one, 104900), [
		"○ [edit] Active · thinking · 3s / 1m43s",
		"○ [scout] Done · finished · 5s total",
	]);
	assert.deepEqual(formatStatusWidget(active, one, 104900, styleFinishedRow), [
		"○ [edit] Active · thinking · 3s / 1m43s",
		"\x1b[38;2;80;87;91m○ [scout] Done · finished · 5s total\x1b[39m",
	]);
	assert.deepEqual(formatStatusWidget(active, many, 104900, styleFinishedRow), [
		"○ [edit] Active · thinking · 3s / 1m43s",
		"\x1b[38;2;80;87;91m↳ 2 finished · notices pending\x1b[39m",
	]);
});

test("widget sanitizes control characters in job, model, activity, and pending labels", () => {
	assert.deepEqual(formatStatusWidget(
		[{
			model: "quick\u001b[31m", inherited: false,
			name: "Line one\nLine two\r\tTail",
			startedMono: 1000,
			activity: { phase: "tool", tool: "bash\nrm\u0007", startedMono: 1000 },
		}],
		[{ model: "scout\u009b31m", inherited: true, name: "Done\r\nNext", runtime: "5s\n" }],
		1000,
	), [
		"○ [quick [31m] Line one Line two  Tail · bash rm  · 0s / 0s",
		"● [scout 31m] Done  Next · finished · 5s  total",
	]);
});

test("configured capacity admits a full batch at 10 and 20 workers and rejects only over-limit starts", async () => {
	for (const limit of [10, 20]) {
		const scheduler = makeLaunchScheduler();
		const h = await makeHarness({ maxActiveWorkers: limit, armLaunch: scheduler.arm });
		try {
			const entries = Array.from({ length: limit }, (_, index) => ({ ...startInput, name: `Job ${index}` }));
			const started = h.supervisor.start(entries, h.snapshot());
			assert.equal(started.jobs.length, limit);
			assert.equal(scheduler.timers.length, limit - 1);
			await h.waitForHandles(1);
			assert.deepEqual((await h.supervisor.status()).capacity, { limit, occupied: limit, available: 0 });
			assert.throws(() => h.supervisor.start([{ ...startInput, name: "Overflow" }], h.snapshot()), {
				code: "at_capacity",
				message: /0 available/,
			});
			assert.equal(scheduler.timers.length, limit - 1, "a rejected start schedules no launch");
		} finally {
			await h.supervisor.shutdown().catch(() => undefined);
			await rm(h.dir, { recursive: true, force: true });
		}
	}
});

test("widget active overflow uses admission order and recomputes at the 6-to-5 boundary", async () => {
	const scheduler = makeLaunchScheduler();
	const h = await makeHarness({ maxActiveWorkers: 6, armLaunch: scheduler.arm });
	try {
		const started = h.supervisor.start(
			Array.from({ length: 6 }, (_, index) => ({ ...startInput, name: `Job ${index}` })),
			h.snapshot(),
		);
		assert.deepEqual(h.widgetUpdates.at(-1), [
			"○ [quick] Job 0 · starting · 0s / 0s",
			"○ [quick] Job 1 · scheduled · 0s / 0s",
			"○ [quick] Job 2 · scheduled · 0s / 0s",
			"○ [quick] Job 3 · scheduled · 0s / 0s",
			"↳ 2 more active (4/6 shown)",
		]);
		while (scheduler.pending().length > 0) scheduler.fireNext();
		await h.waitForHandles(6);
		h.adapter.handles[2]!.activity("responding");
		assert.equal(h.widgetUpdates.at(-1)?.[2], "○ [quick] Job 2 · thinking · 0s / 0s", "activity updates keep admission order");
		assert.equal(h.widgetUpdates.at(-1)?.[4], "↳ 2 more active (4/6 shown)");

		h.adapter.handles[5]!.complete("hidden job done");
		await h.waitForNotices(1);
		assert.deepEqual(h.widgetUpdates.at(-1), [
			"○ [quick] Job 0 · starting · 0s / 0s",
			"○ [quick] Job 1 · starting · 0s / 0s",
			"○ [quick] Job 2 · thinking · 0s / 0s",
			"○ [quick] Job 3 · starting · 0s / 0s",
			"○ [quick] Job 4 · starting · 0s / 0s",
			"○ [quick] Job 5 · finished · 0s total",
		]);
		h.supervisor.acknowledge(started.jobs[5]!.jobId);
		assert.deepEqual(h.widgetUpdates.at(-1), [
			"○ [quick] Job 0 · starting · 0s / 0s",
			"○ [quick] Job 1 · starting · 0s / 0s",
			"○ [quick] Job 2 · thinking · 0s / 0s",
			"○ [quick] Job 3 · starting · 0s / 0s",
			"○ [quick] Job 4 · starting · 0s / 0s",
		], "five remaining active workers fit without a summary");
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("widget completion summary transitions on acknowledgement and result reads do not dismiss it", async () => {
	const scheduler = makeLaunchScheduler();
	const h = await makeHarness({ armLaunch: scheduler.arm });
	try {
		const { jobs: [first, second, third] } = h.supervisor.start([
			{ ...startInput, name: "First" },
			{ ...startInput, name: "Second" },
			{ ...startInput, name: "Third" },
		], h.snapshot());
		assert.ok(first && second && third);
		while (scheduler.pending().length > 0) scheduler.fireNext();
		await h.waitForHandles(3);
		const secondRow = "○ [quick] Second · starting · 0s / 0s";
		const thirdRow = "○ [quick] Third · starting · 0s / 0s";

		h.adapter.handles[0]!.complete("answer one");
		await h.waitForNotices(1);
		assert.deepEqual(h.widgetUpdates.at(-1), [secondRow, thirdRow, "○ [quick] First · finished · 0s total"]);

		h.adapter.handles[1]!.complete("answer two");
		await h.waitForNotices(2);
		assert.deepEqual(h.widgetUpdates.at(-1), [thirdRow, "↳ 2 finished · notices pending"]);

		h.supervisor.acknowledge(first.jobId);
		assert.deepEqual(h.widgetUpdates.at(-1), [thirdRow, "○ [quick] Second · finished · 0s total"]);
		await h.supervisor.result(second.jobId);
		assert.deepEqual(h.widgetUpdates.at(-1), [thirdRow, "○ [quick] Second · finished · 0s total"], "reading the answer does not acknowledge the notice");

		h.supervisor.acknowledge(second.jobId);
		assert.deepEqual(h.widgetUpdates.at(-1), [thirdRow]);
		h.adapter.handles[2]!.complete("answer three");
		await h.waitForNotices(3);
		assert.deepEqual(h.widgetUpdates.at(-1), ["○ [quick] Third · finished · 0s total"]);
		h.supervisor.acknowledge(third.jobId);
		assert.equal(h.widgetUpdates.at(-1), undefined);
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("unconfirmed cleanup keeps the slot occupied and sends no notice until confirmed", async () => {
	const h = await makeHarness({ autoCancel: false, cleanupConfirmTimeoutMs: 60 });
	try {
		const started = startOne(h, startInput);
		await waitFor(() => h.adapter.handles.length === 1, "worker launch");
		await h.supervisor.handleSessionTree();
		// Bounded teardown gave up confirming, but must not claim success.
		assert.ok(h.warnings.some((w) => w.includes("could not be confirmed stopped")), h.warnings.join(" | "));
		let status = await h.supervisor.status();
		assert.equal(status.capacity.occupied, 1, "slot stays occupied while unconfirmed");
		assert.equal(status.active[0]?.state, "cancelling");
		assert.deepEqual(await h.inbox.readAll(), {}, "no terminal record yet");
		assert.equal(h.notices.length, 0);
		await expectCode(h.supervisor.result(started.jobId), "result_not_ready");

		// Cleanup eventually confirms: exactly one terminal record, slot freed, still no notice (silent).
		h.adapter.handles[0]!.complete("late result");
		await waitFor(async () => (await h.supervisor.status()).capacity.occupied === 0, "slot freed after confirmation");
		const all = await h.inbox.readAll();
		assert.deepEqual(Object.keys(all), [started.jobId]);
		assert.equal(all[started.jobId]?.outcome, "completed");
		assert.equal(h.notices.length, 0);
		const result = await h.supervisor.result(started.jobId);
		assert.equal(result.message, "late result");
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("inherited-name job ids are unknown; malformed inbox surfaces on cancel too", async () => {
	const h = await makeHarness();
	try {
		await expectCode(h.supervisor.result("toString"), "unknown_job");
		await expectCode(h.supervisor.cancel("toString"), "unknown_job");
		await expectCode(h.supervisor.cancel("__proto__"), "unknown_job");
		await mkdir(join(h.dir, "inbox"), { recursive: true });
		await writeFile(h.inbox.filePath, "{broken", "utf8");
		await expectCode(h.supervisor.cancel("anything"), "inbox_unavailable");
		await expectCode(h.supervisor.result("anything"), "inbox_unavailable");
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});


test("unknown catalog names reject the whole batch without a slot or worker", async () => {
	const scheduler = makeLaunchScheduler();
	const h = await makeHarness({ armLaunch: scheduler.arm });
	try {
		for (const entry of [{ ...startInput, model: "missing" }, { ...startInput, access: { enable: ["missing"] } }]) {
			assert.throws(() => h.supervisor.start([startInput, entry], h.snapshot()), { code: "invalid_input" });
		}
		assert.equal(scheduler.timers.length, 0);
		assert.equal((await h.supervisor.status()).capacity.occupied, 0);
		assert.equal(h.adapter.handles.length, 0);
	} finally { await h.supervisor.shutdown(); await rm(h.dir, { recursive: true, force: true }); }
});

test("reminders use repeating monotonic intervals and stop on cancellation", async () => {
	let timer: { callback: () => void; delay: number } | undefined;
	const reminders: string[] = [];
	const h = await makeHarness({
		reminderMinutes: 10,
		armReminder(callback, delay) { timer = { callback, delay }; return () => { timer = undefined; }; },
		sendReminder: (message) => reminders.push(message),
	});
	try {
		const { jobId } = startOne(h, startInput);
		await waitFor(() => Boolean(timer));
		assert.equal(timer?.delay, 600_000);
		h.setMono(600_999);
		timer?.callback();
		assert.equal(reminders.length, 0);
		assert.equal(timer?.delay, 1);
		h.setMono(601_000);
		timer?.callback();
		assert.equal(reminders[0], `“Job” has been running for 10m. Worker session: ${join(h.dir, "worker.jsonl")}. If needed, skim recent activity for signs of progress, loops, or blockers.`);
		assert.equal(timer?.delay, 600_000);
		h.setMono(1_201_000);
		timer?.callback();
		assert.match(reminders[1] ?? "", /running for 20m/);
		await h.supervisor.cancel(jobId);
		assert.equal(timer, undefined);
	} finally { await h.supervisor.shutdown(); await rm(h.dir, { recursive: true, force: true }); }
});

test("selection failure is saved without retry", async () => {
 const h = await makeHarness();
 try {
  h.adapter.unavailableModels.add("main");
  const { jobId } = startOne(h, startInput);
  await waitFor(() => h.notices.length === 1);
  assert.equal((await h.supervisor.result(jobId)).outcome, "failed");
  assert.equal(h.adapter.handles.length, 1);
 } finally { await h.supervisor.shutdown(); await rm(h.dir, { recursive: true, force: true }); }
});

test("completions during Escape settlement send once and navigation clears recovery state", async () => {
	const h = await makeHarness();
	try {
		const started = startOne(h, startInput);
		await waitFor(() => h.adapter.handles.length === 1);
		const interrupt = new AbortController();
		h.supervisor.observeEscape(interrupt.signal);
		interrupt.abort();
		h.adapter.handles[0]!.complete("answer");
		await waitFor(async () => (await h.supervisor.status()).unread.length === 1);
		assert.equal(h.notices.length, 0);
		h.supervisor.settled(true);
		assert.deepEqual(h.notices.map(({ jobId }) => jobId), [started.jobId]);
		const outgoing = new AbortController();
		h.supervisor.observeEscape(outgoing.signal);
		outgoing.abort();
		await h.supervisor.shutdown();
		h.supervisor.settled(true);
		assert.equal(h.notices.length, 1);
	} finally { await h.supervisor.shutdown(); await rm(h.dir, { recursive: true, force: true }); }
});

test("completion nudge waits 30 seconds from queueing and fires once without acknowledging", async () => {
	const h = await makeHarness();
	try {
		const started = startOne(h, startInput);
		await waitFor(() => h.adapter.handles.length === 1, "worker launch");
		h.setMono(10_000);
		h.adapter.handles[0]!.complete("answer");
		await waitFor(() => h.notices.length === 1, "completion notice");

		h.setMono(39_999);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, []);

		const widgetCount = h.widgetUpdates.length;
		h.setMono(40_000);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [40_000], "fires at exactly 30 seconds");
		assert.equal(h.widgetUpdates.length, widgetCount, "nudge does not refresh or remove the row");
		assert.equal(h.notices.length, 1, "nudge does not repost the completion notice");
		assert.equal((await h.supervisor.status()).unread.length, 1, "nudge does not mark the result read");

		h.setMono(80_000);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [40_000], "a notice is covered at most once");
		assert.equal((await h.supervisor.result(started.jobId)).message, "answer");

		h.supervisor.acknowledge(started.jobId);
		h.setMono(120_000);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [40_000], "delivery discards nudge state");
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("completion nudge batches overdue notices and lets a younger notice qualify later", async () => {
	const scheduler = makeLaunchScheduler();
	const h = await makeHarness({ armLaunch: scheduler.arm });
	try {
		h.supervisor.start([
			{ ...startInput, name: "A" },
			{ ...startInput, name: "B" },
			{ ...startInput, name: "C" },
		], h.snapshot());
		assert.deepEqual(scheduler.timers.map((timer) => timer.delayMs), [500, 1000]);
		while (scheduler.pending().length > 0) scheduler.fireNext();
		await h.waitForHandles(3);
		h.setMono(10_000);
		h.adapter.handles[0]!.complete("a");
		h.adapter.handles[1]!.complete("b");
		await h.waitForNotices(2);
		h.setMono(25_000);
		h.adapter.handles[2]!.complete("c");
		await h.waitForNotices(3);

		h.setMono(39_999);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, []);

		h.setMono(40_000);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [40_000], "one nudge covers both overdue notices");

		h.setMono(54_999);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [40_000], "younger notice is not covered early");

		// Backlog never clears: A and B are still pending and acknowledged nowhere.
		h.setMono(55_000);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [40_000, 55_000], "younger notice triggers its own nudge");

		h.setMono(90_000);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [40_000, 55_000]);
		assert.equal(h.notices.length, 3);
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("acknowledged or absent pending notices do not produce a nudge", async () => {
	const h = await makeHarness();
	try {
		h.setMono(40_000);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [], "no pending notices");

		const started = startOne(h, startInput);
		await waitFor(() => h.adapter.handles.length === 1, "worker launch");
		h.setMono(50_000);
		h.adapter.handles[0]!.complete("answer");
		await waitFor(() => h.notices.length === 1, "completion notice");
		h.supervisor.acknowledge(started.jobId);
		h.setMono(80_000);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [], "acknowledged before threshold");
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("completion held during Escape starts aging on first send and is not nudged during recovery", async () => {
	const h = await makeHarness();
	try {
		startOne(h, startInput);
		await waitFor(() => h.adapter.handles.length === 1, "worker launch");
		const interrupt = new AbortController();
		h.supervisor.observeEscape(interrupt.signal);
		interrupt.abort();
		h.setMono(10_000);
		h.adapter.handles[0]!.complete("held");
		await waitFor(async () => (await h.supervisor.status()).unread.length === 1, "saved result");
		assert.equal(h.notices.length, 0, "delivery is held during Escape recovery");

		h.setMono(50_000);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [], "held notice has not started aging and recovery blocks nudges");

		h.supervisor.settled(true);
		assert.equal(h.notices.length, 1, "notice is sent after recovery");
		h.setMono(79_999);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, []);
		h.setMono(80_000);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [80_000]);
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("Escape resend preserves original queue age and nudged state", async () => {
	const scheduler = makeLaunchScheduler();
	const h = await makeHarness({ armLaunch: scheduler.arm });
	try {
		h.supervisor.start([
			{ ...startInput, name: "A" },
			{ ...startInput, name: "B" },
		], h.snapshot());
		assert.deepEqual(scheduler.timers.map((timer) => timer.delayMs), [500]);
		scheduler.fireNext();
		await h.waitForHandles(2);
		h.setMono(10_000);
		h.adapter.handles[0]!.complete("a");
		await h.waitForNotices(1);
		h.setMono(25_000);
		h.adapter.handles[1]!.complete("b");
		await h.waitForNotices(2);

		h.setMono(40_000);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [40_000], "only A is overdue at 40s");

		h.setMono(45_000);
		const escape = new AbortController();
		h.supervisor.observeEscape(escape.signal);
		escape.abort();
		h.setMono(55_000);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [40_000], "Escape recovery holds back nudges");
		h.supervisor.settled(true);
		assert.equal(h.notices.length, 4, "both pending notices are resent once");

		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [40_000, 55_000], "B retains its original queue age; A stays covered");
		h.setMono(100_000);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [40_000, 55_000]);
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("navigation and teardown discard pending completion nudge state", async () => {
	const h = await makeHarness();
	try {
		startOne(h, startInput);
		await waitFor(() => h.adapter.handles.length === 1, "first worker launch");
		h.setMono(10_000);
		h.adapter.handles[0]!.complete("navigated");
		await waitFor(() => h.notices.length === 1, "completion notice");
		h.setMono(40_000);
		await h.supervisor.handleSessionTree();
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [], "committed navigation clears pending notices");

		startOne(h, startInput);
		await waitFor(() => h.adapter.handles.length === 2, "second worker launch");
		h.adapter.handles[1]!.complete("shutdown");
		await waitFor(() => h.notices.length === 2, "second completion notice");
		h.setMono(80_000);
		await h.supervisor.shutdown();
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [], "teardown clears pending notices");
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("a failed nudge send is best effort and does not alter delivery", async () => {
	const h = await makeHarness({ throwNudge: true });
	try {
		const started = startOne(h, startInput);
		await waitFor(() => h.adapter.handles.length === 1, "worker launch");
		h.setMono(10_000);
		h.adapter.handles[0]!.complete("answer");
		await waitFor(() => h.notices.length === 1, "completion notice");
		h.setMono(40_000);
		assert.doesNotThrow(() => h.supervisor.maybeNudgeCompletionNotices());
		assert.deepEqual(h.nudges, [40_000]);
		h.setMono(80_000);
		h.supervisor.maybeNudgeCompletionNotices();
		assert.deepEqual(h.nudges, [40_000], "covered notice is not retried after a failed nudge");
		assert.equal(h.notices.length, 1);
		assert.equal((await h.supervisor.result(started.jobId)).message, "answer");
	} finally {
		await h.supervisor.shutdown().catch(() => undefined);
		await rm(h.dir, { recursive: true, force: true });
	}
});

test("finish releases capacity, queue recovery resends only undelivered notices", async () => {
 const h = await makeHarness();
 try {
  const { jobId } = startOne(h, startInput);
  await waitFor(() => h.adapter.handles.length === 1);
  h.setMono(35_000);
  h.adapter.handles[0]!.complete("answer");
  await waitFor(() => h.notices.length === 1);
  assert.equal((await h.supervisor.status()).capacity.occupied, 0);
  assert.deepEqual(h.widgetUpdates.at(-1), ["○ [quick] Job · finished · 34s total"]);
  h.supervisor.settled(true);
  assert.equal(h.notices.length, 1);
  const consumed = new AbortController();
  h.supervisor.observeEscape(consumed.signal);
  await Promise.resolve();
  consumed.abort();
  h.supervisor.settled(true);
  assert.equal(h.notices.length, 1, "generic abort after consumed Escape is not evidence of a cleared queue");
  const escape = new AbortController();
  h.supervisor.observeEscape(escape.signal);
  escape.abort();
  h.supervisor.settled(true);
  assert.equal(h.notices.length, 2);
  h.supervisor.acknowledge(jobId);
  assert.equal(h.widgetUpdates.at(-1), undefined);
  const afterDelivery = new AbortController();
  h.supervisor.observeEscape(afterDelivery.signal);
  afterDelivery.abort();
  h.supervisor.settled(true);
  assert.equal(h.notices.length, 2);
 } finally { await h.supervisor.shutdown(); await rm(h.dir, { recursive: true, force: true }); }
});

test("capability loading table selects automatic and explicit names in order", () => {
 const capabilities: Catalog["capabilities"] = new Map([
  ["legacy", { description: "Legacy", packages: ["p1"], tools: ["legacy_tool"] }],
  ["inherit-hooks", { description: "Inherited hooks", packages: ["p2"], tools: [], loading: "inherit" }],
  ["always-hooks", { description: "Always hooks", packages: ["p3"], tools: [], loading: "always" }],
 ]);
 const catalog: Catalog = { models: new Map(), capabilities, longRunningReminderMinutes: 0, maxActiveWorkers: 5 };
 const names = (access: Access) => selectCapabilities(access, catalog).map((capability) => capability.description);
 assert.deepEqual(names({}), ["Always hooks"]);
 assert.deepEqual(names({ enable: ["legacy"] }), ["Legacy", "Always hooks"]);
 assert.deepEqual(names({ enable: ["inherit-hooks"] }), ["Inherited hooks", "Always hooks"]);
 assert.deepEqual(names("inherit"), ["Inherited hooks", "Always hooks"]);
 assert.deepEqual(names({ enable: ["always-hooks"] }), ["Always hooks"]);
 assert.deepEqual(names({ enable: ["legacy", "inherit-hooks", "legacy"] }), ["Legacy", "Inherited hooks", "Always hooks"]);
 assert.deepEqual(names({ enable: ["always-hooks", "legacy"] }), ["Always hooks", "Legacy"]);
 assert.throws(() => selectCapabilities({ enable: ["missing"] }, catalog), { code: "invalid_input", message: /Unknown capability: missing/ });
});

test("supervisor selects capabilities once per job and context does not change policy", async (t) => {
 const capabilities: Catalog["capabilities"] = new Map([
  ["legacy", { description: "Legacy", packages: ["p1"], tools: ["legacy_tool"] }],
  ["hooks", { description: "Hooks", packages: ["p2"], tools: [], loading: "inherit" }],
  ["always", { description: "Always", packages: ["p3"], tools: [], loading: "always" }],
 ]);
 const scheduler = makeLaunchScheduler();
 const h = await makeHarness({ capabilities, armLaunch: scheduler.arm });
 t.after(async () => { await h.supervisor.shutdown(); await rm(h.dir, { recursive: true, force: true }); });
 const jobs = [
  { ...startInput, name: "fresh", context: "fresh" as const, access: { enable: ["legacy"] } as const },
  { ...startInput, name: "inherit-context", context: "inherit" as const, access: { enable: ["legacy"] } as const },
  { ...startInput, name: "inherited", access: "inherit" as const },
 ];
 h.supervisor.start(jobs, h.snapshot());
 assert.deepEqual(scheduler.timers.map((timer) => timer.delayMs), [500, 1000]);
 while (scheduler.pending().length > 0) scheduler.fireNext();
 assert.equal(h.loadoutCalls.length, 3, "all loadout calls run on their scheduled boundaries");
 assert.deepEqual(h.loadoutCalls.map((call) => call.capabilities.map((capability) => capability.description)), [
  ["Legacy", "Always"],
  ["Legacy", "Always"],
  ["Hooks", "Always"],
 ]);
 for (const call of h.loadoutCalls) await h.adapter.handles[h.loadoutCalls.indexOf(call)]?.cancel();
});

test("a capability package failure fails only its own job in a mixed batch", async (t) => {
 const capabilities: Catalog["capabilities"] = new Map([
  ["legacy", { description: "Legacy", packages: ["git:missing-profile/not-installed"], tools: ["lookup"] }],
 ]);
 const scheduler = makeLaunchScheduler();
 const h = await makeHarness({ capabilities, armLaunch: scheduler.arm });
 t.after(async () => { await h.supervisor.shutdown(); await rm(h.dir, { recursive: true, force: true }); });
 const { jobs: [broken, sibling] } = h.supervisor.start([
  { ...startInput, name: "broken", access: { enable: ["legacy"] } },
  { ...startInput, name: "sibling" },
 ], h.snapshot());
 assert.ok(broken && sibling);
 assert.deepEqual(scheduler.timers.map((timer) => timer.delayMs), [500]);
 await h.waitForNotices(1);
 assert.equal(h.adapter.handles.length, 0, "sibling remains scheduled until its timer fires");
 const failed = await h.supervisor.result(broken.jobId);
 assert.equal(failed.outcome, "failed");
 assert.match(failed.message, /git:missing-profile\/not-installed/);
 scheduler.fireNext();
 await h.waitForHandles(1);
 assert.equal(h.adapter.handles[0]?.spec.task, startInput.task);
 h.adapter.handles[0]!.complete("sibling done");
 await h.waitForNotices(2);
 assert.equal((await h.supervisor.result(sibling.jobId)).outcome, "completed");
});
