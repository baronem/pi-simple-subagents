import { existsSync, realpathSync, renameSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";

export const MANIFEST_ENV = "PI_SIMPLE_SUBAGENTS_WORKER";
export const EXTENSIONS_REPORT_SUFFIX = ".extensions";

function isPlainObject(value) {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value) {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNonemptyString(value) {
	return typeof value === "string" && value.length > 0;
}

function invalidManifest() {
	throw new Error("Invalid worker launch manifest.");
}

/**
 * Validate the flattened manifest shared by the guard, verifier, and SDK worker.
 * Guard-only unit tests can omit the SDK startup fields; worker-sdk requires them.
 */
export function validateWorkerManifest(value, options = {}) {
	if (!isPlainObject(value)) invalidManifest();
	if (!(value.access === "inherit" || (isPlainObject(value.access) && Object.keys(value.access).length > 0))) invalidManifest();
	if (!isStringArray(value.entries) || value.entries.some((entry) => !isNonemptyString(entry))) invalidManifest();
	if (!isPlainObject(value.sources)) invalidManifest();
	for (const [name, paths] of Object.entries(value.sources)) {
		if (!isNonemptyString(name) || !isStringArray(paths) || paths.some((path) => typeof path !== "string")) invalidManifest();
	}
	if (!isStringArray(value.missing)) invalidManifest();
	if (!isNonemptyString(value.marker) || !isNonemptyString(value.token)) invalidManifest();
	if (!isPlainObject(value.expected)) invalidManifest();
	const { provider, modelId, thinking } = value.expected;
	if (!isNonemptyString(provider) || !isNonemptyString(modelId) || !isNonemptyString(thinking)) invalidManifest();

	const startupStrings = ["cwd", "agentDir", "sessionFile", "sdkEntry"];
	for (const field of startupStrings) {
		const fieldValue = value[field];
		if (fieldValue !== undefined && !isNonemptyString(fieldValue)) invalidManifest();
	}
	if (value.sessionDir !== undefined && !isNonemptyString(value.sessionDir)) invalidManifest();
	if (value.projectTrusted !== undefined && typeof value.projectTrusted !== "boolean") invalidManifest();

	if (options.requireStartup) {
		for (const field of startupStrings) {
			if (!isNonemptyString(value[field])) invalidManifest();
		}
		if (typeof value.projectTrusted !== "boolean") invalidManifest();
	}
	return value;
}

export function readWorkerManifest(env = process.env, options = {}) {
	let value;
	try {
		value = JSON.parse(env?.[MANIFEST_ENV] ?? "null");
	} catch {
		invalidManifest();
	}
	return validateWorkerManifest(value, options);
}

/** Canonical path for a file-backed extension entry; built-in/synthetic IDs stay as-is. */
export function canonicalEntry(path) {
	if (!isNonemptyString(path)) return path;
	if (path.startsWith("builtin:") || path.startsWith("<inline:")) return path;
	return isAbsolute(path) ? realpathSync(path) : path;
}

/** Canonical loaded-extension identity from Pi's loaded Extension object. */
export function extensionEntryId(extension) {
	const rawPath = typeof extension?.path === "string" ? extension.path : "";
	if (rawPath.startsWith("builtin:") || rawPath.startsWith("<inline:")) return rawPath;
	const resolvedPath = typeof extension?.resolvedPath === "string" && extension.resolvedPath ? extension.resolvedPath : rawPath;
	if (resolvedPath && isAbsolute(resolvedPath)) {
		try {
			return realpathSync(resolvedPath);
		} catch {
			return resolvedPath;
		}
	}
	return canonicalEntry(resolvedPath || rawPath);
}

export function extensionReportPath(marker) {
	return `${marker}${EXTENSIONS_REPORT_SUFFIX}`;
}

export function validateExtensionReport(value, expectedToken) {
	if (!isPlainObject(value)) throw new Error("Invalid extension startup report.");
	if (!isNonemptyString(value.token)) throw new Error("Invalid extension startup report.");
	if (expectedToken !== undefined && value.token !== expectedToken) {
		throw new Error("Invalid extension startup report token.");
	}
	if (value.kind === "success") return value;
	if (value.kind === "load_failure") {
		if (!isNonemptyString(value.message)) throw new Error("Invalid extension startup report.");
		return value;
	}
	if (value.kind === "collision") {
		if (!Array.isArray(value.conflicts) || value.conflicts.length === 0) {
			throw new Error("Invalid extension startup report.");
		}
		for (const conflict of value.conflicts) {
			if (!isPlainObject(conflict) || !isNonemptyString(conflict.name)) {
				throw new Error("Invalid extension startup report.");
			}
			if (!isStringArray(conflict.entries) || conflict.entries.some((entry) => !isNonemptyString(entry))) {
				throw new Error("Invalid extension startup report.");
			}
			if (new Set(conflict.entries).size < 2) throw new Error("Invalid extension startup report.");
		}
		return value;
	}
	throw new Error("Invalid extension startup report.");
}

/** Atomically write the extension startup report alongside the readiness marker. */
export function writeExtensionReport(marker, report) {
	validateExtensionReport(report);
	const path = extensionReportPath(marker);
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, JSON.stringify(report), { encoding: "utf8", mode: 0o600 });
	renameSync(temporary, path);
	return path;
}

export function readExtensionReport(marker, expectedToken) {
	const path = extensionReportPath(marker);
	if (!existsSync(path)) return undefined;
	const text = readFileSync(path, "utf8");
	let value;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("Invalid extension startup report.");
	}
	return validateExtensionReport(value, expectedToken);
}
