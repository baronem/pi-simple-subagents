import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getPackageDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import {
	MANIFEST_ENV,
	extensionReportPath,
	readExtensionReport,
	readWorkerManifest,
	validateExtensionReport,
	validateWorkerManifest,
	writeExtensionReport,
} from "../src/worker-manifest.mjs";
import {
	applyPiHttpSettings,
	findToolCollisions,
	formatCollisionMessage,
	loadPiCompatibility,
	prepareRequestedEntries,
} from "../src/worker-sdk.mjs";

const commonManifest = {
	access: "inherit",
	entries: ["/a.ts"],
	sources: { read: ["/a.ts"] },
	missing: [],
	marker: "/tmp/marker",
	token: "token-1",
	expected: { provider: "fixture", modelId: "fixture-model", thinking: "low" },
};

const startupManifest = {
	...commonManifest,
	cwd: "/tmp/cwd",
	agentDir: "/tmp/agent",
	sessionFile: "/tmp/session.jsonl",
	projectTrusted: true,
	sdkEntry: "/tmp/pi/dist/index.js",
};

test("manifest validation accepts common and startup manifests and rejects malformed fields", () => {
	assert.equal(validateWorkerManifest(commonManifest), commonManifest);
	assert.equal(validateWorkerManifest(startupManifest, { requireStartup: true }), startupManifest);
	const missingTrust = { ...startupManifest } as Record<string, unknown>;
	delete missingTrust.projectTrusted;
	assert.throws(() => validateWorkerManifest(missingTrust, { requireStartup: true }), /Invalid worker launch manifest/);
	for (const field of ["cwd", "agentDir", "sessionFile", "sdkEntry"]) {
		const incomplete = { ...startupManifest };
		delete (incomplete as Record<string, unknown>)[field];
		assert.throws(() => validateWorkerManifest(incomplete, { requireStartup: true }), /Invalid worker launch manifest/);
	}
	for (const mutate of [
		(value: Record<string, any>) => { value.access = null; },
		(value: Record<string, any>) => { value.access = {}; },
		(value: Record<string, any>) => { value.entries = "not-an-array"; },
		(value: Record<string, any>) => { value.entries = [""]; },
		(value: Record<string, any>) => { value.sources = { read: "not-an-array" }; },
		(value: Record<string, any>) => { value.missing = [1]; },
		(value: Record<string, any>) => { value.marker = ""; },
		(value: Record<string, any>) => { value.token = ""; },
		(value: Record<string, any>) => { value.expected = { provider: "p", modelId: "", thinking: "low" }; },
		(value: Record<string, any>) => { value.projectTrusted = "yes"; },
	]) {
		const value = structuredClone(startupManifest);
		mutate(value);
		assert.throws(() => validateWorkerManifest(value), /Invalid worker launch manifest/);
	}
});

test("readWorkerManifest reads the environment manifest and fails closed", () => {
	const env = { [MANIFEST_ENV]: JSON.stringify(commonManifest) };
	assert.deepEqual(readWorkerManifest(env), commonManifest);
	assert.throws(() => readWorkerManifest({}), /Invalid worker launch manifest/);
	assert.throws(() => readWorkerManifest({ [MANIFEST_ENV]: "{" }), /Invalid worker launch manifest/);
});

test("extension startup reports are validated and written atomically", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pss-report-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const marker = join(dir, "ready");
	const success = { token: "token-1", kind: "success" as const };
	writeExtensionReport(marker, success);
	assert.equal(existsSync(extensionReportPath(marker)), true);
	assert.deepEqual(readExtensionReport(marker, "token-1"), success);
	assert.throws(() => readExtensionReport(marker, "wrong-token"), /Invalid extension startup report token/);

	const collision = {
		token: "token-1",
		kind: "collision" as const,
		conflicts: [{ name: "search", entries: ["/a.ts", "/b.ts"] }],
	};
	writeExtensionReport(join(dir, "collision"), collision);
	assert.deepEqual(readExtensionReport(join(dir, "collision"), "token-1"), collision);

	assert.throws(() => validateExtensionReport({ token: "t", kind: "load_failure", message: "" }), /Invalid extension startup report/);
	assert.throws(() => validateExtensionReport({ token: "t", kind: "collision", conflicts: [{ name: "x", entries: ["/a.ts"] }] }), /Invalid extension startup report/);
	assert.throws(() => validateExtensionReport({ token: "t", kind: "collision", conflicts: [{ name: "x", entries: ["/a.ts", "/a.ts"] }] }), /Invalid extension startup report/);
});

test("tool collisions compare individual extension tool maps, not repeated registrations in one entry", () => {
	const a = { path: "/a.ts", resolvedPath: "/a.ts", tools: new Map([["search", {}], ["other", {}]]) };
	const b = { path: "/b.ts", resolvedPath: "/b.ts", tools: new Map([["search", {}]]) };
	const builtin = { path: "builtin:mcp", resolvedPath: "builtin:mcp", tools: new Map([["search", {}], ["mcp__x__y", {}]]) };
	const sameEntry = { path: "/a.ts", resolvedPath: "/a.ts", tools: new Map([["search", {}]]) };
	assert.deepEqual(findToolCollisions([a, sameEntry]), []);
	const conflicts = findToolCollisions([b, builtin, a]);
	assert.deepEqual(conflicts, [{ name: "search", entries: ["/a.ts", "/b.ts", "builtin:mcp"] }]);
	assert.match(formatCollisionMessage(conflicts), /tool "search" is registered by \/a\.ts, \/b\.ts, builtin:mcp/);
});

test("selected entries are canonicalized and deduplicated by first position", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pss-entry-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, "fixture.mjs");
	await writeFile(file, "export default function () {}\n");
	const entries = prepareRequestedEntries(["builtin:mcp", file, file, "builtin:mcp"], dir);
	assert.deepEqual(entries, ["builtin:mcp", file]);
});

test("HTTP proxy and idle-timeout settings are applied from the effective profile", () => {
	const calls: unknown[] = [];
	const compat = {
		applyHttpProxySettings(proxy?: string) { calls.push(["proxy", proxy]); },
		configureHttpDispatcher(timeoutMs?: number) { calls.push(["timeout", timeoutMs]); },
		takeOverStdout() {},
	};
	const settings = SettingsManager.inMemory({
		httpProxy: "http://127.0.0.1:4321",
		httpIdleTimeoutMs: 9876,
	}, { projectTrusted: false });
	applyPiHttpSettings(compat, settings);
	assert.deepEqual(calls, [["proxy", "http://127.0.0.1:4321"], ["timeout", 9876]]);
});

test("compatibility modules load from both locked Pi versions and apply proxy env", async () => {
	const entries = [join(getPackageDir(), "dist", "index.js")];
	const other = "/opt/pi/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
	if (existsSync(other)) entries.push(other);
	for (const entry of entries) {
		const compat = await loadPiCompatibility(entry);
		assert.equal(typeof compat.applyHttpProxySettings, "function");
		assert.equal(typeof compat.configureHttpDispatcher, "function");
		assert.equal(typeof compat.takeOverStdout, "function");
		const oldHttp = process.env.HTTP_PROXY;
		const oldHttps = process.env.HTTPS_PROXY;
		try {
			delete process.env.HTTP_PROXY;
			delete process.env.HTTPS_PROXY;
			compat.applyHttpProxySettings("http://127.0.0.1:5555");
			assert.equal(process.env.HTTP_PROXY, "http://127.0.0.1:5555");
			assert.equal(process.env.HTTPS_PROXY, "http://127.0.0.1:5555");
		} finally {
			if (oldHttp === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = oldHttp;
			if (oldHttps === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = oldHttps;
		}
	}
	await assert.rejects(loadPiCompatibility("/no/such/pi/dist/index.js"), /Pi SDK entry does not exist/);
});
