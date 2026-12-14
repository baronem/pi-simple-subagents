import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compileFilePolicy, ScopeDenied, workerPrompt } from "../src/file-scope.ts";
import { parseToolInput } from "../src/validate.ts";

const start = { action: "start", type: "edit", name: "scope", task: "task", context: "fresh" };

test("scopes use strict per-action validation and independent defaults", () => {
	for (const bad of [null, [], "**", {}, { allowlist: [], denylist: ["foo"] }, { allowlist: ["foo"], unexpected: 1 },
		{ denylist: [] }, { allowlist: [""] }, { allowlist: [null] }, { allowlist: ["a\0b"] },
		...['[x', 'x]', '{x,y', '@(a|b', 'foo)', '[z-a]'].map((pattern) => ({ allowlist: [pattern] }))]) {
		assert.throws(() => parseToolInput({ ...start, readScope: bad }), { code: "invalid_input", message: /readScope/ });
	}
	assert.throws(() => parseToolInput({ action: "status", readScope: {} }), /not allowed/);
	assert.throws(() => parseToolInput({ ...start, type: "full", readScope: {} }), /can’t enforce file scopes/);
	for (const type of ["scout", "research"]) {
		assert.throws(() => parseToolInput({ ...start, type, writeScope: {} }), /writeScope/);
		assert.deepEqual(parseToolInput({ ...start, type, writeScope: { allowlist: ["nonexistent"] } }), { ...start, type });
	}
	const rule = { denylist: [" no match "] };
	const parsed = parseToolInput({ ...start, writeScope: rule });
	assert.deepEqual(parsed, { ...start, filePolicy: { writeScope: rule } });
	assert.ok(parsed.action === "start" && Object.isFrozen(parsed.filePolicy));
});

test("worker prompt shows only effective rules", () => {
	assert.equal(workerPrompt("task"), "Delegated task:\ntask");
	assert.equal(workerPrompt("task", { readScope: { allowlist: ["a", "b"] }, writeScope: { denylist: ["c"] } }),
		'File scope for this job\nRead allowlist: ["a","b"]\nWrite denylist: ["c"]\nRelative patterns are based on your working directory.\n\nDelegated task:\ntask');
});

test("write denylist globs match newline paths and escaped literal parentheses", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pss-files-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await mkdir(join(cwd, "dir\nname"));
	for (const path of ["\nnotes.txt", "dir\nname/secret.txt", "dir\nname/public.txt", "notes.md", "report(1).ts", "report1.ts"]) {
		await writeFile(join(cwd, path), "");
	}
	for (const [pattern, denied, allowed] of [
		["**/*.txt", "\nnotes.txt", "notes.md"],
		["**/secret.txt", "dir\nname/secret.txt", "dir\nname/public.txt"],
		[String.raw`report\(1\).ts`, "report(1).ts", "report1.ts"],
	] as const) {
		const check = compileFilePolicy({ writeScope: { denylist: [pattern] } }, cwd);
		await assert.rejects(check("write", join(cwd, denied)), ScopeDenied);
		assert.equal(await check("write", join(cwd, allowed)), join(cwd, allowed));
	}
});

test("policy matches literal cwd, hidden and root paths, symlinks and missing suffixes", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pss-files-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const cwd = join(root, "cwd[*]");
	await mkdir(cwd);
	const inside = (p: string) => join(cwd, p);
	const outside = join(root, "outside");
	await mkdir(outside);
	await symlink(outside, inside("linked"));
	await symlink(join(outside, "missing"), inside("dangling"));
	const wildcard = compileFilePolicy({ writeScope: { allowlist: ["**/*.txt"] } }, cwd);
	assert.equal(await wildcard("write", inside(".hidden.txt")), inside(".hidden.txt"));
	assert.equal(await wildcard("write", inside("new/nested/a.txt")), inside("new/nested/a.txt"));
	await assert.rejects(wildcard("write", join(outside, "a.txt")), ScopeDenied);
	await assert.rejects(wildcard("write", inside("linked/a.txt")), ScopeDenied);
	await assert.rejects(wildcard("write", inside("dangling/a.txt")), { code: "ENOENT" });
	const allow = compileFilePolicy({ writeScope: { allowlist: ["linked/**", `${outside}/**`, "literal\\[x\\].txt"] } }, cwd);
	assert.equal(await allow("write", inside("linked/new/a.txt")), join(outside, "new/a.txt"));
	assert.equal(await allow("write", inside("literal[x].txt")), inside("literal[x].txt"));
	const deny = compileFilePolicy({ readScope: { denylist: ["linked/**", `${outside}/blocked/**`] } }, cwd);
	await assert.rejects(deny("read", inside("linked/foo")), /matches this job’s read denylist/);
	await assert.rejects(deny("edit", join(outside, "blocked", "foo")), ScopeDenied);
	assert.equal(await deny("write", inside("linked/foo")), inside("linked/foo"));
	assert.equal(await deny("read", join(outside, "foo")), join(outside, "foo"));
});
