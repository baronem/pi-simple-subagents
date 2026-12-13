import { spawn } from "node:child_process";
import { access, mkdir, open, readFile, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { OUTCOMES, ToolError, type InboxMessageRecord, type Outcome } from "./types.ts";

export type InboxData = Record<string, InboxMessageRecord>;

export function inboxFilePath(agentDir: string, mainSessionId: string): string {
	return join(agentDir, "pi-simple-subagents", "inbox", `${mainSessionId}.json`);
}

let tmpCounter = 0;

function isValidRecord(value: unknown): value is InboxMessageRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.name === "string" &&
		typeof record.outcome === "string" &&
		(OUTCOMES as readonly string[]).includes(record.outcome) &&
		typeof record.finishedAt === "string" &&
		typeof record.read === "boolean" &&
		typeof record.message === "string"
	);
}

function unavailable(message: string): ToolError {
	return new ToolError("inbox_unavailable", message);
}

export interface InboxStoreOptions {
	/** Bounded `flock -w` wait in seconds for the cross-process lock. */
	lockWaitSeconds?: number;
	/**
	 * Test-only seam: when set, `put` signals `<gateDir>/written-<jobId>` after
	 * the record is durable, then holds its return until `<gateDir>/release-<jobId>`
	 * appears (or a bounded timeout). Used to race publication against session
	 * navigation deterministically. Unset in production.
	 */
	gateDir?: string;
}

/**
 * One JSON file per primary session, keyed directly by job ID.
 *
 * Writes are serialized by an in-process queue and, across processes, by a
 * kernel `flock` on `<file>.lock` held over the entire read–modify–rename:
 * the lock is taken in fd mode (a short-lived `flock` helper inherits the
 * open descriptor; the parent keeps the same file description, so closing
 * the parent handle releases it and a crashed writer releases it via the
 * kernel). No PID/token/stale-lock protocol — the lock file is never
 * unlinked, truncated, or renamed. Missing `flock`, timeout, or open
 * failures surface as `inbox_unavailable`; there is no unlocked fallback.
 * Plain reads stay lock-free (atomic rename gives complete snapshots).
 * A malformed existing file is an error and is never replaced. All job-ID
 * lookups are own-key only and the in-memory map is prototype-free.
 *
 * Linux with `flock` on PATH is the supported setup (see README).
 */
export class InboxStore {
	readonly filePath: string;
	private readonly lockWaitSeconds: number;
	private readonly gateDir: string | undefined;
	private chain: Promise<unknown> = Promise.resolve();

	constructor(filePath: string, options: InboxStoreOptions = {}) {
		this.filePath = filePath;
		this.lockWaitSeconds = options.lockWaitSeconds ?? 10;
		this.gateDir = options.gateDir;
	}

	private get lockPath(): string {
		return `${this.filePath}.lock`;
	}

	private enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.chain.then(operation, operation);
		// Keep the chain alive after a failed operation without swallowing its error for the caller.
		this.chain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	private flockLock(handle: FileHandle): Promise<void> {
		const seconds = String(Math.max(0, this.lockWaitSeconds));
		return new Promise<void>((resolve, reject) => {
			let child;
			try {
				child = spawn("flock", ["-x", "-w", seconds, "3"], {
					stdio: ["ignore", "ignore", "pipe", handle.fd],
				});
			} catch (error) {
				reject(unavailable(`Could not lock the subagent inbox at ${this.filePath}: ${String(error)}`));
				return;
			}
			let stderr = "";
			child.stderr?.on("data", (chunk) => {
				stderr += String(chunk);
			});
			child.once("error", (error) => {
				reject(
					unavailable(
						`Could not lock the subagent inbox at ${this.filePath} (is flock installed?): ${error.message}`,
					),
				);
			});
			child.once("exit", (code) => {
				if (code === 0) resolve();
				else
					reject(
						unavailable(
							`Could not lock the subagent inbox at ${this.filePath} within ${seconds}s${stderr.trim() ? `: ${stderr.trim()}` : ""}.`,
						),
					);
			});
		});
	}

	private async withLock<T>(operation: () => Promise<T>): Promise<T> {
		let handle: FileHandle;
		try {
			await mkdir(dirname(this.filePath), { recursive: true });
			handle = await open(this.lockPath, "a", 0o600);
		} catch (error) {
			throw unavailable(`Could not lock the subagent inbox at ${this.filePath}: ${String(error)}`);
		}
		try {
			await this.flockLock(handle);
			return await operation();
		} finally {
			await handle.close().catch(() => undefined);
		}
	}

	private async readAllUnlocked(): Promise<InboxData> {
		let text: string;
		try {
			text = await readFile(this.filePath, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return Object.create(null) as InboxData;
			throw unavailable(`Could not read the subagent inbox at ${this.filePath}: ${String(error)}`);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			throw unavailable(
				`The subagent inbox at ${this.filePath} is malformed and was left unchanged. Fix or remove that file, then try again.`,
			);
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw unavailable(
				`The subagent inbox at ${this.filePath} is malformed and was left unchanged. Fix or remove that file, then try again.`,
			);
		}
		const data: InboxData = Object.create(null) as InboxData;
		for (const [jobId, record] of Object.entries(parsed as Record<string, unknown>)) {
			if (!isValidRecord(record)) {
				throw unavailable(
					`The subagent inbox at ${this.filePath} contains a malformed entry for job ${jobId} and was left unchanged.`,
				);
			}
			data[jobId] = { ...record, outcome: record.outcome as Outcome };
		}
		return data;
	}

	private async writeAllUnlocked(data: InboxData): Promise<void> {
		const dir = dirname(this.filePath);
		const tmp = join(dir, `.inbox-${process.pid}-${++tmpCounter}.tmp`);
		try {
			await mkdir(dir, { recursive: true });
			await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
			await rename(tmp, this.filePath);
		} catch (error) {
			await rm(tmp, { force: true }).catch(() => undefined);
			throw unavailable(`Could not save the subagent inbox at ${this.filePath}: ${String(error)}`);
		}
	}

	/** Test seam (see InboxStoreOptions.gateDir): hold the return after durability. */
	private async gateAfterWrite(jobId: string): Promise<void> {
		if (!this.gateDir) return;
		await mkdir(this.gateDir, { recursive: true });
		await writeFile(join(this.gateDir, `written-${jobId}`), "1", "utf8");
		const release = join(this.gateDir, `release-${jobId}`);
		const deadline = Date.now() + 30000;
		for (;;) {
			try {
				await access(release);
				return;
			} catch {
				if (Date.now() >= deadline) return;
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
		}
	}

	/** Atomic snapshot read; never takes the lock and never mutates. */
	async readAll(): Promise<InboxData> {
		return { ...(await this.enqueue(() => this.readAllUnlocked())) };
	}

	async put(jobId: string, record: InboxMessageRecord): Promise<void> {
		await this.enqueue(() =>
			this.withLock(async () => {
				const data = await this.readAllUnlocked();
				data[jobId] = { ...record };
				await this.writeAllUnlocked(data);
			}),
		);
		await this.gateAfterWrite(jobId);
	}

	/** Returns the stored message (now marked read), or undefined when the job is unknown here. */
	markRead(jobId: string): Promise<InboxMessageRecord | undefined> {
		return this.enqueue(() =>
			this.withLock(async () => {
				const data = await this.readAllUnlocked();
				if (!Object.hasOwn(data, jobId)) return undefined;
				const record = data[jobId]!;
				if (!record.read) {
					record.read = true;
					await this.writeAllUnlocked(data);
				}
				return { ...record };
			}),
		);
	}

	listUnread(): Promise<Array<{ jobId: string; name: string; outcome: Outcome }>> {
		return this.enqueue(async () => {
			const data = await this.readAllUnlocked();
			return Object.entries(data)
				.filter(([, record]) => !record.read)
				.map(([jobId, record]) => ({ jobId, name: record.name, outcome: record.outcome }));
		});
	}
}
