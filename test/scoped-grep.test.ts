import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { compileFilePolicy } from "../src/file-scope.ts";
import { scopedGrep } from "../src/scoped-grep.ts";

const rg = execFileSync("which", ["rg"], { encoding: "utf8" }).trim();
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

async function grep(tool: ReturnType<typeof scopedGrep>, cwd: string, args: Parameters<typeof tool.execute>[1]) {
	const result = await tool.execute("grep", args, AbortSignal.timeout(5000), undefined,
		{ cwd } as Parameters<typeof tool.execute>[4]);
	const content = result.content[0];
	assert.ok(content?.type === "text");
	return { text: content.text, details: result.details };
}

async function fixture(t: TestContext, discovery?: string) {
	const cwd = await mkdtemp(join(tmpdir(), "pss-scoped-grep-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const log = join(cwd, "searches");
	const bin = join(cwd, "rg");
	await writeFile(bin, `#!/bin/sh
if [ "$2" = --files ]; then
	${discovery ?? `exec ${quote(rg)} "$@"`}
fi
(
	while [ "$1" != -- ]; do shift; done
	shift
	printf '%s\\n' "$PWD" "$@" >> ${quote(log)}
)
exec ${quote(rg)} "$@"
`, { mode: 0o755 });
	return { cwd, log, findRg: async () => bin };
}

test("glob narrows an explicit file without expanding read grants", async (t) => {
	const { cwd, log, findRg } = await fixture(t);
	await writeFile(join(cwd, "demo.txt"), "needle\n");
	await writeFile(join(cwd, "secret.txt"), "needle\n");
	const tool = scopedGrep(cwd, compileFilePolicy({ read: ["demo.txt"] }, cwd), findRg);
	for (const [path, glob] of [["demo.txt", "*.md"], ["secret.txt", "*.txt"]]) {
		assert.equal((await grep(tool, cwd, { path, glob, pattern: "needle" })).text, "No matches found");
	}
	await assert.rejects(readFile(log), { code: "ENOENT" });
	assert.match((await grep(tool, cwd, { path: "demo.txt", glob: "*.txt", pattern: "needle" })).text, /needle/);
});

test("real discovery filters aliases on both spellings and never searches child symlinks or FIFOs", async (t) => {
	const { cwd, log, findRg } = await fixture(t);
	const root = join(cwd, "real");
	await mkdir(join(root, "sub"), { recursive: true });
	await symlink(root, join(cwd, "alias"));
	for (const file of [".hidden.txt", "public.txt", "canonical.txt", "lexical.txt", "ignored.txt", "sub/regular.txt"]) {
		await writeFile(join(root, file), "needle\n");
	}
	await writeFile(join(root, ".ignore"), "ignored.txt\n");
	await symlink("canonical.txt", join(root, "file-link.txt"));
	await symlink("sub", join(root, "dir-link"));
	execFileSync("mkfifo", [join(root, "fifo.txt")]);
	const deny = compileFilePolicy({ read: ["**", "!real/canonical.txt", "!alias/lexical.txt", "!real/.ignore"] }, cwd);
	const tool = scopedGrep(cwd, deny, findRg);
	const result = await grep(tool, cwd, { path: "alias", pattern: "needle" });
	assert.deepEqual(result.text.split("\n").sort(), [".hidden.txt", "public.txt", "sub/regular.txt"].map((file) => `${file}:1: needle`));
	const [where, pattern, ...files] = (await readFile(log, "utf8")).trimEnd().split("\n");
	assert.equal(where, root);
	assert.equal(pattern, "needle");
	assert.deepEqual(files.sort(), ["./.hidden.txt", "./public.txt", "./sub/regular.txt"]);
	// An explicit positive rg glob overrides ignore rules, but not the scope.
	assert.equal((await grep(tool, cwd, { path: "alias", glob: "./ignored.txt", pattern: "needle" })).text, "ignored.txt:1: needle");
	assert.equal((await grep(tool, cwd, { path: "alias", glob: "./canonical.txt", pattern: "needle" })).text, "No matches found");

	const allow = compileFilePolicy({ read: ["alias/*.txt", "real/public.txt"] }, cwd);
	assert.equal((await grep(scopedGrep(cwd, allow, findRg), cwd, { path: "alias", pattern: "needle" })).text, "public.txt:1: needle");
	await symlink("public.txt", join(root, "public-link.txt"));
	const direct = await grep(tool, cwd, { path: "alias/public-link.txt", pattern: "needle" });
	assert.equal(direct.text, "public-link.txt:1: needle");
	assert.ok((await readFile(log, "utf8")).endsWith(`\nneedle\n${join(root, "public.txt")}\n`));
});

function hangingDiscovery(count: number) {
	return `exec ${quote(process.execPath)} -e ${quote(`
		const fs = require('node:fs');
		fs.writeFileSync('producer.pid', String(process.pid));
		process.stdout.write(Array.from({length: ${count}}, (_, i) => './f' + i + '.txt\\0').join(''));
		setInterval(() => {}, 1000);
	`)}`;
}

async function assertReaped(cwd: string) {
	const pid = Number(await readFile(join(cwd, "producer.pid"), "utf8"));
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

test("cross-batch match limit reaps a discovery producer that never finishes", async (t) => {
	const { cwd, log, findRg } = await fixture(t, hangingDiscovery(288));
	await Promise.all(Array.from({ length: 288 }, (_, i) => writeFile(join(cwd, `f${i}.txt`),
		i === 0 || i === 32 ? "before\nneedle\nafter\n" : "irrelevant\n")));
	const check = compileFilePolicy({ read: ["*.txt"] }, cwd);
	const result = await grep(scopedGrep(cwd, check, findRg), cwd, { pattern: "needle", context: 1, limit: 1 });
	assert.equal(result.details?.matchLimitReached, 1);
	assert.match(result.text, /^f0\.txt-1- before\nf0\.txt:2: needle\nf0\.txt-3- after\n\n\[/);
	const entries = (await readFile(log, "utf8")).trimEnd().split("\n");
	assert.deepEqual(entries.slice(32, 37), ["./f30.txt", "./f31.txt", cwd, "needle", "./f32.txt"]);
	assert.equal(entries.length, 292);
	await assertReaped(cwd);
});

test("output limit reaps discovery without reaching the match limit", async (t) => {
	const { cwd, findRg } = await fixture(t, hangingDiscovery(32));
	await Promise.all(Array.from({ length: 32 }, (_, i) => writeFile(join(cwd, `f${i}.txt`),
		i === 0 ? (`needle ${"x".repeat(480)}\n`).repeat(200) : "irrelevant\n")));
	const check = compileFilePolicy({ read: ["*.txt"] }, cwd);
	const result = await grep(scopedGrep(cwd, check, findRg), cwd, { pattern: "needle", limit: 1000 });
	assert.ok(result.details?.truncation?.truncated);
	assert.equal(result.details?.matchLimitReached, undefined);
	await assertReaped(cwd);
});

test("invalid discovery operands fail closed before content search", async (t) => {
	const { cwd, log, findRg } = await fixture(t, "printf './safe.txt\\000../outside.txt\\000'; exit 0");
	const check = compileFilePolicy({ read: ["**", "!secret.txt"] }, cwd);
	await assert.rejects(grep(scopedGrep(cwd, check, findRg), cwd, { pattern: "needle" }), /Invalid relative ripgrep candidate path/);
	await assert.rejects(readFile(log), { code: "ENOENT" });
});
