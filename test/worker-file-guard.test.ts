import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ScopeDenied } from "../src/file-scope.ts";
import { MANIFEST_ENV } from "../src/worker-loadout.ts";
import workerFileGuard, { readWorkerManifest } from "../src/worker-file-guard.ts";

type GuardTool = Parameters<ExtensionAPI["registerTool"]>[0];
type Tools = Map<string, GuardTool>;

async function withGuard(
	access: unknown,
	fn: (context: { dir: string; tools: Tools; run: (name: string, args: unknown) => Promise<any> }) => Promise<void>,
): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "pss-guard-"));
	const previousCwd = process.cwd();
	const previousManifest = process.env[MANIFEST_ENV];
	const tools: Tools = new Map();
	try {
		process.chdir(dir);
		process.env[MANIFEST_ENV] = JSON.stringify({
			marker: "fixture-marker",
			token: "fixture-token",
			sources: {},
			missing: [],
			entries: [],
			access,
			expected: { provider: "fixture", modelId: "fixture-model", thinking: "low" },
		});
		workerFileGuard({
			registerTool(definition: GuardTool) {
				tools.set(definition.name, definition);
			},
		} as unknown as ExtensionAPI);
		const run = async (name: string, args: unknown) => {
			const tool = tools.get(name);
			assert.ok(tool, `missing guarded tool ${name}`);
			return tool.execute("call", args as never, undefined, undefined, { cwd: dir } as never);
		};
		await fn({ dir, tools, run });
	} finally {
		if (previousManifest === undefined) delete process.env[MANIFEST_ENV];
		else process.env[MANIFEST_ENV] = previousManifest;
		process.chdir(previousCwd);
		await rm(dir, { recursive: true, force: true });
	}
}

test("explicit access registers baseline wrappers and write-only edit uses the write grant", async () => {
	await withGuard({ write: ["allowed.txt"] }, async ({ dir, tools, run }) => {
		assert.deepEqual([...tools.keys()].sort(), ["edit", "find", "grep", "ls", "read", "write"]);
		await writeFile(join(dir, "allowed.txt"), "alpha fixture\n");
		await writeFile(join(dir, "denied.txt"), "keep alpha\n");

		const edited = await run("edit", { path: "allowed.txt", edits: [{ oldText: "alpha", newText: "beta" }] });
		assert.match(edited.content[0].text, /Successfully replaced 1 block/);
		assert.equal(await readFile(join(dir, "allowed.txt"), "utf8"), "beta fixture\n");

		await assert.rejects(run("edit", { path: "denied.txt", edits: [{ oldText: "alpha", newText: "beta" }] }), /Cannot edit "denied.txt": outside this job’s file grants/);
		assert.equal(await readFile(join(dir, "denied.txt"), "utf8"), "keep alpha\n");

		await assert.rejects(run("read", { path: "allowed.txt" }), /Cannot read.*file grants/);
		const grep = await run("grep", { pattern: "fixture" });
		assert.equal(grep.content[0].text, "No matches found");
	});
});

test("guarded write creates nested files only under its write grants", async () => {
	await withGuard({ write: ["new/**"] }, async ({ dir, run }) => {
		const written = await run("write", { path: "new/nested/file.txt", content: "created" });
		assert.match(written.content[0].text, /Successfully wrote/);
		assert.equal(await readFile(join(dir, "new", "nested", "file.txt"), "utf8"), "created");

		await assert.rejects(run("write", { path: "blocked/nested/file.txt", content: "denied" }), ScopeDenied);
		assert.equal(existsSync(join(dir, "blocked")), false, "denied write must not create its parent directory");
	});
});

test("guarded read checks both the requested spelling and Pi's alternate filename", async () => {
	for (const [read, allowed] of [
		[["file's.txt"], false],
		[["file’s.txt"], false],
		[["file's.txt", "file’s.txt"], true],
	] as const) {
		await withGuard({ read }, async ({ dir, run }) => {
			const alternate = "file’s.txt";
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, alternate), "fallback secret");
			if (allowed) {
				const result = await run("read", { path: "file's.txt" });
				assert.match(result.content[0].text, /fallback secret/);
			} else {
				await assert.rejects(run("read", { path: "file's.txt" }), (error: unknown) => {
					assert.ok(error instanceof ScopeDenied);
					assert.match(error.message, /Cannot read.*file grants/);
					assert.ok(!error.message.includes("fallback secret"));
					return true;
				});
			}
		});
	}
});

test("malformed or absent worker manifests fail closed", () => {
	const previousManifest = process.env[MANIFEST_ENV];
	try {
		for (const manifest of [
			undefined,
			"null",
			"{}",
			JSON.stringify({ marker: "m", token: "t", sources: {}, missing: [], access: "inherit", expected: { provider: "p", modelId: "", thinking: "low" } }),
			JSON.stringify({ marker: "m", token: "t", sources: { read: "not-an-array" }, missing: [], access: "inherit", expected: { provider: "p", modelId: "m", thinking: "low" } }),
		]) {
			if (manifest === undefined) delete process.env[MANIFEST_ENV];
			else process.env[MANIFEST_ENV] = manifest;
			assert.throws(readWorkerManifest, /Invalid worker launch manifest/);
		}
	} finally {
		if (previousManifest === undefined) delete process.env[MANIFEST_ENV];
		else process.env[MANIFEST_ENV] = previousManifest;
	}
});

test("inherited access does not register explicit wrappers", async () => {
	await withGuard("inherit", async ({ tools }) => {
		assert.equal(tools.size, 0);
	});
});
