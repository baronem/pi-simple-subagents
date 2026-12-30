import { existsSync, realpathSync, writeSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	canonicalEntry,
	extensionEntryId,
	readWorkerManifest,
	writeExtensionReport,
} from "./worker-manifest.mjs";

const SUPPORTED_BUILTINS = {
	codemode: (sdk) => sdk.createCodemodeExtension?.(),
	mcp: (sdk) => sdk.createMcpExtension?.(),
	"tool-search": (sdk) => sdk.createToolSearchExtension?.(),
};

const KNOWN_BUILTIN_NAMES = ["codemode", "mcp", "tool-search", "llama.cpp"];
const SENTINEL = "mcp__pi_simple_subagents_no_tool";

class StartupReportedError extends Error {}

function compareStrings(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}

function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

function writeStderr(message) {
	const text = message.endsWith("\n") ? message : `${message}\n`;
	try {
		writeSync(2, text);
	} catch {
		/* diagnostics are best effort */
	}
}

/**
 * Resolve internal compatibility modules shipped by the hosting Pi installation.
 * The public root entry is imported from manifest.sdkEntry; only the HTTP
 * dispatcher and stdout takeover helpers are not public root exports.
 */
export async function loadPiCompatibility(sdkEntry) {
	if (!sdkEntry || !existsSync(sdkEntry)) {
		throw new Error(`Pi SDK entry does not exist: ${sdkEntry}`);
	}
	const base = pathToFileURL(sdkEntry);
	const load = async (relative, purpose) => {
		try {
			return await import(new URL(relative, base).href);
		} catch (error) {
			throw new Error(`Unsupported Pi SDK installation for ${purpose}: could not load ${relative} from ${sdkEntry}: ${errorMessage(error)}`);
		}
	};
	const http = await load("./core/http-dispatcher.js", "HTTP proxy and idle-timeout settings");
	const output = await load("./core/output-guard.js", "RPC stdout isolation");
	if (typeof http.applyHttpProxySettings !== "function" || typeof http.configureHttpDispatcher !== "function") {
		throw new Error(`Unsupported Pi SDK installation: ${sdkEntry} lacks HTTP dispatcher compatibility exports.`);
	}
	if (typeof output.takeOverStdout !== "function") {
		throw new Error(`Unsupported Pi SDK installation: ${sdkEntry} lacks stdout takeover compatibility export.`);
	}
	return {
		applyHttpProxySettings: http.applyHttpProxySettings,
		configureHttpDispatcher: http.configureHttpDispatcher,
		takeOverStdout: output.takeOverStdout,
	};
}

/** Apply the same profile network settings the Pi CLI applies before requests. */
export function applyPiHttpSettings(compat, settingsManager) {
	const proxy = settingsManager.getGlobalSettings?.()?.httpProxy ?? settingsManager.getSettings?.()?.httpProxy;
	compat.applyHttpProxySettings(proxy);
	compat.configureHttpDispatcher(settingsManager.getHttpIdleTimeoutMs());
}

/** Canonicalize and deduplicate selected entries while keeping their first position. */
export function prepareRequestedEntries(entries, cwd = process.cwd()) {
	const prepared = [];
	const seen = new Set();
	for (const entry of entries) {
		let canonical;
		if (entry.startsWith("builtin:") || entry.startsWith("<inline:")) {
			canonical = entry;
		} else {
			const absolute = isAbsolute(entry) ? entry : resolve(cwd, entry);
			try {
				canonical = canonicalEntry(absolute);
			} catch {
				canonical = absolute;
			}
		}
		if (seen.has(canonical)) continue;
		seen.add(canonical);
		prepared.push(canonical);
	}
	return prepared;
}

/**
 * Read each loaded extension's own tool map. A repeated registration within
 * one entry is one owner; the same tool name from two distinct entries is a
 * collision.
 */
export function findToolCollisions(extensions) {
	const owners = new Map();
	for (const extension of extensions ?? []) {
		if (!extension || !(extension.tools instanceof Map)) continue;
		const id = extensionEntryId(extension);
		if (!id) continue;
		for (const toolName of extension.tools.keys()) {
			if (typeof toolName !== "string" || !toolName) continue;
			let set = owners.get(toolName);
			if (!set) {
				set = new Set();
				owners.set(toolName, set);
			}
			set.add(id);
		}
	}
	const conflicts = [];
	for (const [name, set] of owners) {
		if (set.size < 2) continue;
		conflicts.push({ name, entries: [...set].sort(compareStrings) });
	}
	conflicts.sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.entries.join("\0"), b.entries.join("\0")));
	return conflicts;
}

export function formatCollisionMessage(conflicts) {
	return conflicts
		.map(({ name, entries }) => `tool "${name}" is registered by ${entries.join(", ")}`)
		.join("; ");
}

function formatLoaderErrors(errors) {
	return (errors ?? [])
		.map(({ path, error }) => `${path}: ${error}`)
		.join("; ");
}

function missingRequestedEntries(extensions, requestedIds) {
	const loaded = new Set((extensions ?? []).map((extension) => extensionEntryId(extension)));
	return requestedIds.filter((id) => !loaded.has(id));
}

function describeFailure({ missing, loaderErrors, serviceErrors }) {
	const parts = [];
	if (loaderErrors.length) parts.push(formatLoaderErrors(loaderErrors));
	if (missing.length) {
		const missingText = `Selected extension entries did not load: ${missing.join(", ")}`;
		if (!parts.length) parts.push(missingText);
	}
	if (serviceErrors.length) parts.push(serviceErrors.join("; "));
	return parts.filter(Boolean).join("; ") || "Selected extension startup failed.";
}

function buildToolOptions(loadout) {
	const names = Object.keys(loadout.sources);
	const useSentinel = !names.some((name) => name.startsWith("mcp__"));
	return {
		tools: [...names, ...(useSentinel ? [SENTINEL] : [])],
		excludeTools: useSentinel ? ["subagent", SENTINEL] : ["subagent"],
		noTools: loadout.access === "inherit" ? undefined : "builtin",
	};
}

function buildBuiltinDescriptors(manifest, requestedEntries, sdk) {
	const descriptors = [];
	for (const entry of requestedEntries) {
		if (!entry.startsWith("builtin:")) continue;
		const name = entry.slice("builtin:".length);
		const create = SUPPORTED_BUILTINS[name];
		if (!create) {
			throw new StartupReportedError(`Unsupported built-in extension ${entry} selected for worker.`);
		}
		const factory = create(sdk);
		if (typeof factory !== "function") {
			throw new StartupReportedError(`Unsupported Pi SDK installation: no factory for selected built-in extension ${entry}.`);
		}
		// Do not mark these replaceable: a collision must be reported, not used
		// to silently drop another selected extension.
		descriptors.push({ name, factory, builtin: true });
	}
	return descriptors;
}

function createExtensionCheckFactory({ getResourceLoader, requestedIds, emitReport }) {
	return {
		name: "pi-simple-subagents-extension-check",
		hidden: true,
		factory: (pi) => {
			pi.on("resources_discover", async () => {
				try {
					const resourceLoader = getResourceLoader();
					if (!resourceLoader) throw new Error("Resource loader is unavailable.");
					const result = resourceLoader.getExtensions();
					const collisions = findToolCollisions(result.extensions);
					if (collisions.length) {
						emitReport({ kind: "collision", conflicts: collisions });
						return;
					}
					const loaderErrors = result.errors ?? [];
					const missing = missingRequestedEntries(result.extensions, requestedIds);
					if (loaderErrors.length || missing.length) {
						emitReport({ kind: "load_failure", message: describeFailure({ missing, loaderErrors, serviceErrors: [] }) });
						return;
					}
					emitReport({ kind: "success" });
				} catch (error) {
					emitReport({ kind: "load_failure", message: `Extension startup check failed: ${errorMessage(error)}` });
				}
			});
		},
	};
}

async function runWorkerSdk() {
	let manifest;
	try {
		manifest = readWorkerManifest(process.env, { requireStartup: true });
	} catch (error) {
		writeStderr(`Worker SDK failed to start: ${errorMessage(error)}`);
		process.exit(1);
	}

	const reportState = { written: false };
	const emitReport = (report) => {
		if (reportState.written) return;
		try {
			writeExtensionReport(manifest.marker, { token: manifest.token, ...report });
			reportState.written = true;
		} catch (error) {
			writeStderr(`Worker SDK could not write extension startup report: ${errorMessage(error)}`);
		}
	};

	// These must be set before Pi or any user extension module is imported.
	process.env.PI_CODING_AGENT_DIR = manifest.agentDir;
	process.env.PI_OFFLINE = "1";
	process.env.PI_SKIP_VERSION_CHECK = "1";

	try {
		if (!isAbsolute(manifest.cwd)) throw new Error(`Worker cwd must be absolute: ${manifest.cwd}`);
		if (!isAbsolute(manifest.agentDir)) throw new Error(`Worker agent directory must be absolute: ${manifest.agentDir}`);
		if (!isAbsolute(manifest.sessionFile)) throw new Error(`Worker session file must be absolute: ${manifest.sessionFile}`);
		if (!isAbsolute(manifest.sdkEntry)) throw new Error(`Worker SDK entry must be absolute: ${manifest.sdkEntry}`);
		if (!existsSync(manifest.cwd)) throw new Error(`Worker cwd does not exist: ${manifest.cwd}`);
		process.chdir(manifest.cwd);
	} catch (error) {
		emitReport({ kind: "load_failure", message: errorMessage(error) });
		writeStderr(`Worker SDK failed to start: ${errorMessage(error)}`);
		process.exit(1);
	}

	let sdk;
	let compat;
	let requestedEntries;
	let builtinDescriptors;
	try {
		sdk = await import(pathToFileURL(manifest.sdkEntry).href);
		if (typeof sdk.createAgentSessionServices !== "function" ||
			typeof sdk.createAgentSessionFromServices !== "function" ||
			typeof sdk.createAgentSessionRuntime !== "function" ||
			typeof sdk.runRpcMode !== "function" ||
			typeof sdk.SessionManager?.open !== "function" ||
			typeof sdk.SettingsManager?.create !== "function") {
			throw new Error(`Pi SDK entry does not export the required agent session APIs: ${manifest.sdkEntry}`);
		}
		compat = await loadPiCompatibility(manifest.sdkEntry);
		compat.takeOverStdout();
		requestedEntries = prepareRequestedEntries(manifest.entries, manifest.cwd);
		builtinDescriptors = buildBuiltinDescriptors(manifest, requestedEntries, sdk);
	} catch (error) {
		emitReport({ kind: "load_failure", message: errorMessage(error) });
		writeStderr(`Worker SDK failed to start: ${errorMessage(error)}`);
		process.exit(1);
	}

	const requestedIds = requestedEntries;
	const disabledBuiltinExtensions = KNOWN_BUILTIN_NAMES
		.filter((name) => !requestedIds.includes(`builtin:${name}`));
	const toolOptions = buildToolOptions(manifest);
	const expected = manifest.expected;
	const expectedRef = `${expected.provider}/${expected.modelId}`;

	let initialSettingsManager;
	try {
		initialSettingsManager = sdk.SettingsManager.create(manifest.cwd, manifest.agentDir, {
			projectTrusted: manifest.projectTrusted,
		});
		applyPiHttpSettings(compat, initialSettingsManager);
	} catch (error) {
		emitReport({ kind: "load_failure", message: `Could not initialize worker settings: ${errorMessage(error)}` });
		writeStderr(`Worker SDK failed to start: ${errorMessage(error)}`);
		process.exit(1);
	}

	let sessionManager;
	try {
		sessionManager = sdk.SessionManager.open(manifest.sessionFile, manifest.sessionDir, manifest.cwd);
	} catch (error) {
		emitReport({ kind: "load_failure", message: `Could not open worker session: ${errorMessage(error)}` });
		writeStderr(`Worker SDK failed to start: ${errorMessage(error)}`);
		process.exit(1);
	}

	let firstRuntime = true;
	const createRuntime = async (options) => {
		const isInitial = firstRuntime;
		firstRuntime = false;
		let settingsManager;
		try {
			settingsManager = isInitial && initialSettingsManager
				? initialSettingsManager
				: sdk.SettingsManager.create(options.cwd, options.agentDir, { projectTrusted: manifest.projectTrusted });
			applyPiHttpSettings(compat, settingsManager);
		} catch (error) {
			if (isInitial) {
				emitReport({ kind: "load_failure", message: `Could not initialize worker settings: ${errorMessage(error)}` });
				throw new StartupReportedError(`Could not initialize worker settings: ${errorMessage(error)}`);
			}
			throw error;
		}

		let currentResourceLoader;
		const extensionCheck = createExtensionCheckFactory({
			getResourceLoader: () => currentResourceLoader,
			requestedIds,
			emitReport: (report) => {
				if (isInitial) emitReport(report);
			},
		});

		let services;
		try {
			services = await sdk.createAgentSessionServices({
				cwd: options.cwd,
				agentDir: options.agentDir,
				settingsManager,
				modelRuntimeSignal: AbortSignal.timeout(15_000),
				resourceLoaderOptions: {
					packageCommandOutput: "capture",
					additionalExtensionPaths: requestedEntries,
					noExtensions: true,
					disabledBuiltinExtensions,
					extensionFactories: [...builtinDescriptors, extensionCheck],
				},
			});
			currentResourceLoader = services.resourceLoader;
			applyPiHttpSettings(compat, settingsManager);
		} catch (error) {
			if (isInitial) {
				const message = `Extension startup failed: ${errorMessage(error)}`;
				emitReport({ kind: "load_failure", message });
				throw new StartupReportedError(message);
			}
			throw error;
		}

		for (const settingsError of settingsManager.drainErrors?.() ?? []) {
			const where = settingsError.path ?? settingsError.scope;
			writeStderr(`Worker settings warning (${where}): ${errorMessage(settingsError.error)}`);
		}

		// Check collisions before classifying loader diagnostics as failures, so
		// one clear structured collision report wins over Pi's raw diagnostics.
		const extensionsResult = services.resourceLoader.getExtensions();
		const collisions = findToolCollisions(extensionsResult.extensions);
		if (collisions.length) {
			if (isInitial) emitReport({ kind: "collision", conflicts: collisions });
			throw new StartupReportedError(`Extension tool collision: ${formatCollisionMessage(collisions)}`);
		}

		const loaderErrors = extensionsResult.errors ?? [];
		const serviceErrors = (services.diagnostics ?? [])
			.filter((diagnostic) => diagnostic.type === "error")
			.map((diagnostic) => diagnostic.message);
		for (const diagnostic of services.diagnostics ?? []) {
			if (diagnostic.type === "warning") writeStderr(`Worker service warning: ${diagnostic.message}`);
		}
		for (const warning of extensionsResult.warnings ?? []) {
			writeStderr(`Worker extension warning (${warning.path}): ${warning.warning}`);
		}
		const missing = missingRequestedEntries(extensionsResult.extensions, requestedIds);
		if (loaderErrors.length || serviceErrors.length || missing.length) {
			const message = describeFailure({ missing, loaderErrors, serviceErrors });
			if (isInitial) emitReport({ kind: "load_failure", message });
			throw new StartupReportedError(message);
		}

		const model = services.modelRuntime.getModel(expected.provider, expected.modelId);
		if (!model) {
			const message = `Configured worker model ${expectedRef} is not in the worker model registry.`;
			if (isInitial) emitReport({ kind: "load_failure", message });
			throw new StartupReportedError(message);
		}

		let created;
		try {
			created = await sdk.createAgentSessionFromServices({
				services,
				sessionManager: options.sessionManager,
				sessionStartEvent: options.sessionStartEvent,
				model,
				thinkingLevel: expected.thinking,
				tools: toolOptions.tools,
				excludeTools: toolOptions.excludeTools,
				noTools: toolOptions.noTools,
			});
		} catch (error) {
			if (isInitial) {
				const message = `Could not create worker session: ${errorMessage(error)}`;
				emitReport({ kind: "load_failure", message });
				throw new StartupReportedError(message);
			}
			throw error;
		}

		const selectedModel = created.session.model;
		if (!selectedModel || selectedModel.provider !== expected.provider || selectedModel.id !== expected.modelId) {
			const actual = selectedModel ? `${selectedModel.provider}/${selectedModel.id}` : "no model";
			const message = `Configured worker model is ${expectedRef}, but the selected model is ${actual}.`;
			if (isInitial) emitReport({ kind: "load_failure", message });
			throw new StartupReportedError(message);
		}
		if (created.session.thinkingLevel !== expected.thinking) {
			const message = `Configured worker thinking level is ${expected.thinking}, but the selected thinking level is ${created.session.thinkingLevel ?? "unknown"} for ${expectedRef}.`;
			if (isInitial) emitReport({ kind: "load_failure", message });
			throw new StartupReportedError(message);
		}

		const diagnostics = [...(services.diagnostics ?? [])];
		return {
			...created,
			services,
			diagnostics,
		};
	};

	try {
		const runtime = await sdk.createAgentSessionRuntime(createRuntime, {
			cwd: manifest.cwd,
			agentDir: manifest.agentDir,
			sessionManager,
		});
		sdk.initTheme(runtime.services.settingsManager.getTheme(), false);
		await sdk.runRpcMode(runtime);
	} catch (error) {
		const message = errorMessage(error);
		if (!reportState.written) {
			emitReport({ kind: "load_failure", message });
			writeStderr(`Worker SDK failed to start: ${message}`);
		} else {
			writeStderr(`Worker SDK failed: ${message}`);
		}
		process.exit(1);
	}
}

function isEntryModule() {
	const argv1 = process.argv[1];
	if (!argv1) return false;
	try {
		return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return resolve(argv1) === fileURLToPath(import.meta.url);
	}
}

if (isEntryModule()) {
	void runWorkerSdk().catch((error) => {
		writeStderr(`Worker SDK failed: ${errorMessage(error)}`);
		process.exit(1);
	});
}
