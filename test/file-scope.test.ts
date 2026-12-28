import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compileFilePolicy, parseAccess, ScopeDenied, workerPrompt } from "../src/file-scope.ts";
test("exclusions match newline paths and escaped literal parentheses", async (t) => {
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
		const check = compileFilePolicy({ write: ["**", `!${pattern}`] }, cwd);
		await assert.rejects(check("write", join(cwd, denied)), ScopeDenied);
		assert.equal(await check("write", join(cwd, allowed)), join(cwd, allowed));
	}
});

test("exclusions always win; escaped leading exclamation is a literal allow", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pss-files-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	for (const read of [["**", "!secret.txt", "secret.txt"], ["!secret.txt", "secret.txt", "**"]]) {
		const check = compileFilePolicy({ read }, cwd);
		await assert.rejects(check("read", join(cwd, "secret.txt")), ScopeDenied);
		assert.equal(await check("read", join(cwd, "public.txt")), join(cwd, "public.txt"));
	}
	const literal = compileFilePolicy({ read: [String.raw`\!literal.txt`] }, cwd);
	assert.equal(await literal("read", join(cwd, "!literal.txt")), join(cwd, "!literal.txt"));
	await assert.rejects(literal("read", join(cwd, "literal.txt")), ScopeDenied);
});

test("valid exclusions with simple, nested, and leading ./ wildcards still apply", async (t) => {
 const cwd = await mkdtemp(join(tmpdir(), "pss-files-"));
 t.after(() => rm(cwd, { recursive: true, force: true }));
 await mkdir(join(cwd, "src"));
 for (const path of ["secret.txt", "src/secret.txt", "src/public.txt", "public.txt"]) {
  await writeFile(join(cwd, path), "");
 }
 for (const [exclusion, denied, allowed] of [
  ["!secret*", "secret.txt", "src/public.txt"],
  ["!src/secret*", "src/secret.txt", "src/public.txt"],
  ["!./src/secret*", "src/secret.txt", "src/public.txt"],
 ] as const) {
  const access = parseAccess({ read: ["**", exclusion] });
  if (access === "inherit") throw new Error("expected explicit access");
  const check = compileFilePolicy(access, cwd);
  await assert.rejects(check("read", join(cwd, denied)), ScopeDenied);
  assert.equal(await check("read", join(cwd, allowed)), join(cwd, allowed));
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
	const wildcard = compileFilePolicy({ write: ["**/*.txt"] }, cwd);
	assert.equal(await wildcard("write", inside(".hidden.txt")), inside(".hidden.txt"));
	assert.equal(await wildcard("write", inside("new/nested/a.txt")), inside("new/nested/a.txt"));
	await assert.rejects(wildcard("write", join(outside, "a.txt")), ScopeDenied);
	await assert.rejects(wildcard("write", inside("linked/a.txt")), ScopeDenied);
	await assert.rejects(wildcard("write", inside("dangling/a.txt")), { code: "ENOENT" });
	const allow = compileFilePolicy({ write: ["linked/**", `${outside}/**`, "literal\\[x\\].txt"] }, cwd);
	assert.equal(await allow("write", inside("linked/new/a.txt")), join(outside, "new/a.txt"));
	assert.equal(await allow("write", inside("literal[x].txt")), inside("literal[x].txt"));
	const deny = compileFilePolicy({ read: ["!linked/**", `${outside}/**`, "**", `!${outside}/blocked/**`] }, cwd);
	await assert.rejects(deny("read", inside("linked/foo")), ScopeDenied);
	await assert.rejects(deny("edit", join(outside, "blocked", "foo")), ScopeDenied);
	await assert.rejects(deny("write", inside("linked/foo")), ScopeDenied);
	assert.equal(await deny("read", join(outside, "foo")), join(outside, "foo"));
});
