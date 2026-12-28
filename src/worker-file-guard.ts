import { constants } from "node:fs";
import { access, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
	createEditToolDefinition, createFindToolDefinition,
	createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition,
	detectSupportedImageMimeTypeFromFile, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { compileFilePolicy, normalizeToolPath, parseAccess, type CheckFile } from "./file-scope.ts";
import { scopedGrep } from "./scoped-grep.ts";
import { MANIFEST_ENV, type ExpectedSelection, type Loadout } from "./worker-loadout.ts";

function guardedRead(cwd: string, check: CheckFile): ReturnType<typeof createReadToolDefinition> {
	return {
		...createReadToolDefinition(cwd),
		execute(...args) {
			const requested = normalizeToolPath(args[1].path, args[4]?.cwd || cwd);
			const target = async (path: string) => {
				// Alternate filenames selected by Pi must pass in addition to the input.
				if (requested !== path) await check("read", requested, args[1].path);
				return check("read", path, args[1].path);
			};
			return createReadToolDefinition(cwd, { operations: {
				access: async (path) => access(await target(path), constants.R_OK),
				detectImageMimeType: async (path) => detectSupportedImageMimeTypeFromFile(await target(path)),
				readFile: async (path) => readFile(await target(path)),
				async *createReadStream(path, options) {
					const signal = options?.signal;
					const checked = await target(path);
					signal?.throwIfAborted();
					const file = await open(checked, "r");
					try {
						// As in Pi, cap regular files at their size at open. Size-zero
						// sources (including procfs files) are read through EOF.
						const info = await file.stat();
						yield* file.createReadStream({
							autoClose: false, signal,
							end: info.isFile() && info.size > 0 ? info.size - 1 : undefined,
						});
					} finally { await file.close(); }
				},
			} }).execute(...args);
		},
	};
}

function guardedWrite(cwd: string, check: CheckFile): ReturnType<typeof createWriteToolDefinition> {
	return {
		...createWriteToolDefinition(cwd),
		execute(...args) {
			const requested = normalizeToolPath(args[1].path, args[4]?.cwd || cwd);
			return createWriteToolDefinition(cwd, { operations: {
				async mkdir(dir) {
					if (dir !== dirname(requested)) throw new Error("Could not verify the write destination.");
					await check("write", requested, args[1].path);
					await mkdir(dir, { recursive: true });
				},
				writeFile: async (path, content) => writeFile(await check("write", path, args[1].path), content, "utf8"),
			} }).execute(...args);
		},
	};
}

function guardedEdit(cwd: string, check: CheckFile): ReturnType<typeof createEditToolDefinition> {
	return {
		...createEditToolDefinition(cwd),
		execute(...args) {
			const target = (path: string) => check("edit", path, args[1].path);
			return createEditToolDefinition(cwd, { operations: {
				access: async (path) => access(await target(path), constants.R_OK | constants.W_OK),
				readFile: async (path) => readFile(await target(path)),
				writeFile: async (path, content) => writeFile(await target(path), content, "utf8"),
			} }).execute(...args);
		},
	};
}

export function readWorkerManifest() {
 const config = JSON.parse(process.env[MANIFEST_ENV] ?? "null") as (Loadout & { marker: string; token: string; expected: ExpectedSelection }) | null;
 if (!config || typeof config.marker !== "string" || typeof config.token !== "string" || !config.token ||
  !config.sources || typeof config.sources !== "object" || !Array.isArray(config.missing) ||
  !config.expected || typeof config.expected.provider !== "string" || !config.expected.provider ||
  typeof config.expected.modelId !== "string" || !config.expected.modelId ||
  typeof config.expected.thinking !== "string" || !config.expected.thinking ||
  Object.values(config.sources).some((paths) => !Array.isArray(paths) || paths.some((path) => typeof path !== "string"))) {
  throw new Error("Invalid worker launch manifest.");
 }
 return config;
}

export default function workerFileGuard(pi: ExtensionAPI) {
 const config = readWorkerManifest();
 const policy = parseAccess(config.access);
 const cwd = process.cwd();
 if (policy !== "inherit") {
  const check = compileFilePolicy(policy, cwd);
  pi.registerTool(guardedRead(cwd, check));
  pi.registerTool(scopedGrep(cwd, check));
  pi.registerTool(createFindToolDefinition(cwd));
  pi.registerTool(createLsToolDefinition(cwd));
  pi.registerTool(guardedWrite(cwd, check));
  pi.registerTool(guardedEdit(cwd, check));
 }
}
