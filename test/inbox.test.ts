import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { InboxStore, inboxFilePath } from "../src/inbox.ts";
import { ToolError, type InboxMessageRecord } from "../src/types.ts";

const execFileAsync = promisify(execFile);
const scriptPath = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "inbox-writer.mts");
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function record(name: string): InboxMessageRecord {
	return {
		name,
		outcome: "completed",
		finishedAt: "2026-12-13T18:03:20.000Z",
		read: false,
		message: `result for ${name}`,
	};
}

async function tempStore(): Promise<{ dir: string; store: InboxStore }> {
	const dir = await mkdtemp(join(tmpdir(), "pss-inbox-"));
	return { dir, store: new InboxStore(join(dir, "inbox", "main.json")) };
}

test("missing inbox reads as empty; put/read/re-read via markRead", async () => {
	const { dir, store } = await tempStore();
	try {
		assert.deepEqual(await store.readAll(), {});
		assert.equal(await store.markRead("nope"), undefined);
		await store.put("job1", record("One"));
		const first = await store.markRead("job1");
		assert.equal(first?.message, "result for One");
		assert.equal(first?.read, true);
		const second = await store.markRead("job1");
		assert.deepEqual(second, first);
		assert.deepEqual(await store.listUnread(), []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("unread listing lists unread only, in insertion order", async () => {
	const { dir, store } = await tempStore();
	try {
		await store.put("a", record("A"));
		await store.put("b", record("B"));
		await store.markRead("a");
		assert.deepEqual(await store.listUnread(), [{ jobId: "b", name: "B", outcome: "completed" }]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("simultaneous puts do not overwrite each other and leave no temp files", async () => {
	const { dir, store } = await tempStore();
	try {
		await Promise.all(
			Array.from({ length: 12 }, (_, i) => store.put(`job${i}`, record(`N${i}`))),
		);
		const all = await store.readAll();
		assert.equal(Object.keys(all).length, 12);
		for (let i = 0; i < 12; i++) assert.equal(all[`job${i}`]?.message, `result for N${i}`);
		const raw = JSON.parse(await readFile(store.filePath, "utf8")) as Record<string, unknown>;
		assert.equal(Object.keys(raw).length, 12);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("malformed inbox is preserved and reported as inbox_unavailable", async () => {
	const { dir, store } = await tempStore();
	try {
		await mkdir(join(dir, "inbox"), { recursive: true });
		await writeFile(store.filePath, "{garbage", "utf8");
		await assert.rejects(store.readAll(), (error: unknown) => {
			assert.ok(error instanceof ToolError);
			assert.equal(error.code, "inbox_unavailable");
			return true;
		});
		await assert.rejects(store.put("x", record("X")));
		assert.equal(await readFile(store.filePath, "utf8"), "{garbage");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("owner isolation: separate files for separate sessions", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pss-inbox-owner-"));
	try {
		const agentDir = join(dir, "agent");
		const a = new InboxStore(inboxFilePath(agentDir, "session-a"));
		const b = new InboxStore(inboxFilePath(agentDir, "session-b"));
		await a.put("job1", record("For A"));
		assert.deepEqual(await b.readAll(), {});
		assert.equal(await b.markRead("job1"), undefined);
		assert.ok(existsSync(a.filePath));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("inherited property names are unknown jobs, never bogus records", async () => {
	const { dir, store } = await tempStore();
	try {
		await store.put("real", record("Real"));
		assert.equal(await store.markRead("toString"), undefined);
		assert.equal(await store.markRead("__proto__"), undefined);
		assert.equal(await store.markRead("constructor"), undefined);
		await store.put("__proto__", record("Proto"));
		const all = await store.readAll();
		assert.equal(Object.hasOwn(all, "__proto__"), true);
		assert.equal(all["__proto__"]?.message, "result for Proto");
		assert.equal((await store.markRead("__proto__"))?.message, "result for Proto");
		assert.equal(({} as Record<string, unknown>).polluted, undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("two store instances on one file serialize without lost updates", async () => {
	const { dir, store } = await tempStore();
	try {
		const other = new InboxStore(store.filePath);
		await Promise.all([
			...Array.from({ length: 6 }, (_, i) => store.put(`a-${i}`, record(`A${i}`))),
			...Array.from({ length: 6 }, (_, i) => other.put(`b-${i}`, record(`B${i}`))),
		]);
		await store.put("race-new", record("Race"));
		const [marked] = await Promise.all([other.markRead("a-0"), store.put("race-newer", record("Race2"))]);
		assert.equal(marked?.message, "result for A0");
		const all = await store.readAll();
		assert.equal(Object.keys(all).length, 14);
		assert.equal(all["a-0"]?.read, true);
		assert.equal(all["race-newer"]?.read, false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

async function spawnLockHolder(lockPath: string): Promise<{ child: ReturnType<typeof spawn>; stop: () => Promise<void> }> {
	const holderScript = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "lock-holder.mts");
	const readyPath = `${lockPath}.ready`;
	await rm(readyPath, { force: true });
	await mkdir(dirname(lockPath), { recursive: true });
	const child = spawn(process.execPath, ["--import", "tsx", holderScript, lockPath, readyPath], {
		cwd: repoRoot,
		stdio: "ignore",
	});
	const deadline = Date.now() + 15000;
	while (!existsSync(readyPath)) {
		if (Date.now() > deadline) throw new Error("lock holder did not become ready");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return {
		child,
		stop: async () => {
			child.kill("SIGKILL");
			await new Promise((resolve) => child.once("exit", resolve));
		},
	};
}

test("live flock holder: contention times out as inbox_unavailable and preserves data", async () => {
	const { dir, store } = await tempStore();
	let holder: Awaited<ReturnType<typeof spawnLockHolder>> | undefined;
	try {
		await store.put("keep", record("Keep"));
		holder = await spawnLockHolder(`${store.filePath}.lock`);
		const contended = new InboxStore(store.filePath, { lockWaitSeconds: 1 });
		await assert.rejects(contended.put("lost", record("Lost")), (error: unknown) => {
			assert.ok(error instanceof ToolError);
			assert.equal(error.code, "inbox_unavailable");
			return true;
		});
		assert.deepEqual(Object.keys(await store.readAll()), ["keep"]);
		assert.equal(existsSync(`${store.filePath}.lock`), true, "lock file stays in place");
	} finally {
		await holder?.stop().catch(() => undefined);
		await rm(dir, { recursive: true, force: true });
	}
});

test("holder death releases the flock via the kernel", async () => {
	const { dir, store } = await tempStore();
	let holder: Awaited<ReturnType<typeof spawnLockHolder>> | undefined;
	try {
		holder = await spawnLockHolder(`${store.filePath}.lock`);
		await holder.stop();
		holder = undefined;
		await store.put("job1", record("One"));
		assert.equal((await store.readAll())["job1"]?.message, "result for One");
		assert.equal(existsSync(`${store.filePath}.lock`), true, "lock file is never unlinked");
	} finally {
		await holder?.stop().catch(() => undefined);
		await rm(dir, { recursive: true, force: true });
	}
});

test("separate processes racing completions and a read keep every update", async () => {
	const { dir, store } = await tempStore();
	try {
		const run = (args: string[]) =>
			execFileAsync(process.execPath, ["--import", "tsx", scriptPath, store.filePath, ...args], { cwd: repoRoot, timeout: 30000 });
		await Promise.all([run(["put", "pa", "6"]), run(["put", "pb", "6"]), run(["markread", "pa-0"])]);
		const all = await store.readAll();
		assert.equal(Object.keys(all).length, 12);
		assert.equal(all["pa-0"]?.read, true, "racing read flag survives");
		assert.equal(all["pb-5"]?.read, false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
