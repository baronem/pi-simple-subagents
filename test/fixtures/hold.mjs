import { existsSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { readIdentity } from "./owned-processes.mjs";

const DEFAULT_TTL_MS = 60_000;
const RELEASE_POLL_MS = 25;

function fail(message) {
	process.stderr.write(`${message}\n`);
	process.exit(1);
}

function parseTtl() {
	const raw = process.env.SIMPLE_SUBAGENT_HOLD_TTL_MS;
	if (raw === undefined || raw === "") return DEFAULT_TTL_MS;
	if (!/^\d+$/.test(raw)) fail("SIMPLE_SUBAGENT_HOLD_TTL_MS must be a nonnegative integer");
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value <= 0) {
		fail("SIMPLE_SUBAGENT_HOLD_TTL_MS must be a positive integer");
	}
	return value;
}

const [, , readinessPath, option, ...extra] = process.argv;
if (!readinessPath || (option && option !== "--ignore-term") || extra.length) {
	fail("Usage: node hold.mjs <absolute-readiness-json-path> [--ignore-term]");
}
if (!isAbsolute(readinessPath)) {
	fail(`Readiness path must be absolute: ${readinessPath}`);
}
if (process.platform !== "linux") {
	fail("The test hold helper requires Linux /proc");
}

const identity = readIdentity(process.pid);
if (!identity) fail("Could not read the hold process identity from /proc");

const ttlMs = parseTtl();
if (option === "--ignore-term") process.on("SIGTERM", () => {});
const releasePath = `${readinessPath}.release`;
const temporaryPath = `${readinessPath}.tmp-${process.pid}`;
try {
	const payload = `${JSON.stringify({ pid: identity.pid, startTime: identity.startTime })}\n`;
	writeFileSync(temporaryPath, payload, { encoding: "utf8", mode: 0o600 });
	renameSync(temporaryPath, readinessPath);
} catch (error) {
	try {
		unlinkSync(temporaryPath);
	} catch {
		/* best effort */
	}
	fail(`Could not publish hold readiness: ${error instanceof Error ? error.message : String(error)}`);
}

const startedAt = performance.now();
const checkReleased = () => {
	try {
		if (existsSync(releasePath)) process.exit(0);
	} catch {
		/* assume not released yet */
	}
	if (performance.now() - startedAt >= ttlMs) process.exit(0);
};
checkReleased();
// Keep the event loop alive until release, expiry, or a signal terminates us.
setInterval(checkReleased, RELEASE_POLL_MS);
