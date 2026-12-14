import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import picomatch from "picomatch";
import { ToolError, type FilePolicy, type FileRule, type WorkerType } from "./types.ts";

export const SCOPE_ENV = "PI_SIMPLE_SUBAGENTS_FILE_SCOPE";
const fields = ["readScope", "writeScope"] as const;
export const FULL_SCOPE_ERROR = "`full` workers can’t enforce file scopes: Bash, MCP, and codemode can bypass them. Use `scout` or `research` for scoped reads, or `edit` for scoped writes.";

function invalid(message: string): never {
	throw new ToolError("invalid_input", message);
}

function compile(pattern: string, field: string): RegExp {
	try {
		// Disable shortcuts and demand that regex construction errors propagate.
		return picomatch.makeRe(pattern, { strictBrackets: true, dot: true, nonegate: true, fastpaths: false, debug: true, flags: "s" });
	} catch (error) {
		return invalid(`Invalid ${field} pattern ${JSON.stringify(pattern)}: ${String(error)}`);
	}
}

function parseRule(value: unknown, field: string): FileRule {
	const badRule = () => invalid(`Field "${field}" must be an object with exactly one non-empty allowlist or denylist.`);
	if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return badRule();
	const keys = Reflect.ownKeys(value);
	const mode = keys[0];
	if (keys.length !== 1 || (mode !== "allowlist" && mode !== "denylist")) return badRule();
	const entries: unknown = (value as Record<string, unknown>)[mode];
	if (!Array.isArray(entries) || !entries.length) return badRule();
	const patterns = Array.from(entries, (pattern: unknown, index) => {
		if (typeof pattern !== "string" || !pattern.length || pattern.includes("\0")) {
			return invalid(`Invalid ${field}.${mode} entry ${index + 1}: expected a non-empty path string without NUL.${typeof pattern === "string" ? ` Pattern: ${JSON.stringify(pattern)}.` : ""}`);
		}
		compile(pattern, field);
		return pattern;
	});
	return Object.freeze({ [mode]: Object.freeze(patterns) }) as FileRule;
}

export function parseFilePolicy(input: Record<string, unknown>, type: WorkerType): FilePolicy | undefined {
	if (type === "full" && fields.some((field) => Object.hasOwn(input, field))) invalid(FULL_SCOPE_ERROR);
	const policy: { readScope?: FileRule; writeScope?: FileRule } = {};
	for (const field of fields) {
		if (!Object.hasOwn(input, field)) continue;
		const rule = parseRule(input[field], field);
		if (field === "readScope" || type === "edit") policy[field] = rule;
	}
	return Object.keys(policy).length ? Object.freeze(policy) : undefined;
}

function ruleParts(rule: FileRule) {
	return "allowlist" in rule ? ["allowlist", rule.allowlist] as const : ["denylist", rule.denylist] as const;
}

export function workerPrompt(task: string, policy?: FilePolicy): string {
	const delegated = `Delegated task:\n${task}`;
	if (!policy) return delegated;
	const rules = fields.flatMap((field) => {
		const rule = policy[field];
		if (!rule) return [];
		const [mode, patterns] = ruleParts(rule);
		return [`${field === "readScope" ? "Read" : "Write"} ${mode}: ${JSON.stringify(patterns)}`];
	});
	return rules.length ? `File scope for this job\n${rules.join("\n")}\nRelative patterns are based on your working directory.\n\n${delegated}` : delegated;
}

export class ScopeDenied extends Error {}
type Operation = "read" | "write" | "edit" | "grep";

export function compileFilePolicy(policy: FilePolicy, cwd: string) {
	const rules = fields.flatMap((field) => {
		const rule = policy[field];
		if (!rule) return [];
		const [mode, patterns] = ruleParts(rule);
		const matches = patterns.map((pattern) => {
			// Exact paths can spell a normalized target with redundant segments.
			// Do not normalize raw glob syntax or escaped separators.
			if (!/[\\|]/.test(pattern) && !picomatch.scan(pattern, { nonegate: true }).isGlob) {
				pattern = normalize(pattern);
				if (pattern !== "/") pattern = pattern.replace(/\/$/, "");
			}
			if (isAbsolute(pattern)) {
				const regex = compile(pattern, field);
				return (path: string) => regex.test(path);
			}
			// Match relative to a literal anchor, not a glob containing the cwd.
			// Only an explicit leading ../ can move that anchor outside the cwd.
			let anchor = cwd;
			while (pattern.startsWith("./") || pattern.startsWith("../")) {
				if (pattern.startsWith("../")) { anchor = dirname(anchor); pattern = pattern.slice(3); }
				else pattern = pattern.slice(2);
			}
			const regex = compile(pattern || ".", field);
			return (path: string) => {
				const name = relative(anchor, path);
				return !isAbsolute(name) && name !== ".." && !name.startsWith("../") && regex.test(name || ".");
			};
		});
		return [{ field, mode, matches }];
	});
	const blocked = ({ mode, matches }: typeof rules[number], target: string) =>
		matches.some((match) => match(target)) === (mode === "denylist");
	const readRule = rules.find(({ field }) => field === "readScope");
	const checkFile = async (operation: Operation, path: string, display = path): Promise<string> => {
		const applicable = rules.filter(({ field }) => operation === "edit" || (field === "readScope" ? operation !== "write" : operation === "write"));
		const check = (target: string) => {
			const rule = applicable.find((rule) => blocked(rule, target));
			if (!rule) return;
			const { field, mode } = rule;
			const access = field === "readScope" ? "read" : "write";
			const why = mode === "denylist" ? `that path matches this job’s ${access} denylist` : `this job’s ${access} allowlist does not permit that path`;
			throw new ScopeDenied(`Cannot ${operation} ${JSON.stringify(display)}: ${why}. This restriction is intentional. Do not try to bypass it. If you cannot finish within scope, report what was blocked and why you need it in your result for the agent that delegated the task.`);
		};
		if (!applicable.length) return path;
		check(path);
		const target = await resolveFileTarget(path);
		check(target);
		return target;
	};
	return Object.assign(checkFile, {
		// For a canonical root and a no-follow directory walk, neither spelling
		// needs per-file filesystem resolution. Do not use this for direct I/O.
		allowsDiscoveredRead: (requested: string, canonical: string) => !readRule ||
			(!blocked(readRule, requested) && (requested === canonical || !blocked(readRule, canonical))),
	});
}

export type CheckFile = ReturnType<typeof compileFilePolicy>;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export async function resolveExistingTarget(path: string): Promise<string> {
	// Never authorize a replacement-character spelling of an invalid filename.
	const target = await realpath(path, { encoding: "buffer" });
	try { return utf8.decode(target); } catch {
		throw new Error(`Cannot resolve ${JSON.stringify(path)} to a UTF-8 path.`);
	}
}

async function resolveFileTarget(path: string): Promise<string> {
	try {
		return await resolveExistingTarget(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		// lstat sees dangling links that realpath does not. Walking upward also
		// detects dangling ancestors; other errors never imply permission.
		try { await lstat(path); } catch (missing) {
			if ((missing as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw missing;
			return join(await resolveFileTarget(dirname(path)), basename(path));
		}
		throw error;
	}
}

// Pi 1.10's Linux tool input normalization (not a public export). The guarded
// read/write/edit operation hooks still authorize the actual paths Pi supplies.
export function normalizeToolPath(input: string, cwd: string): string {
	let path = input.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
	if (path === "~" || path.startsWith("~/")) path = join(homedir(), path.slice(2));
	if (path.startsWith("file://")) path = fileURLToPath(path);
	return resolve(cwd, path);
}
