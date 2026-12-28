import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import picomatch from "picomatch";
import { ToolError, type Access, type FilePolicy } from "./types.ts";
const fields = ["read", "write"] as const;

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

function validateWildcardSyntax(body: string, pattern: string, field: string): void {
 if (!picomatch.scan(body, { nonegate: true }).isGlob) return;
 if (body.includes("//")) {
  invalid(`Invalid ${field} wildcard pattern ${JSON.stringify(pattern)}: repeated "/" separators are not allowed.`);
 }
 let rest = body;
 while (rest.startsWith("./") || rest.startsWith("../")) {
  rest = rest.slice(rest.startsWith("./") ? 2 : 3);
 }
 if (rest.split("/").some((segment) => segment === "." || segment === "..")) {
  invalid(`Invalid ${field} wildcard pattern ${JSON.stringify(pattern)}: interior "." or ".." segments are not allowed.`);
 }
}

export function parseAccess(value: unknown): Access {
 if (value === "inherit") return value;
 if (!value || typeof value !== "object" || Array.isArray(value)) return invalid("Expected an access object or inherit.");
 const entries = Object.entries(value);
 if (!entries.length) return invalid("Access must not be empty.");
 const result: Record<string, readonly string[]> = {};
 for (const [field, list] of entries) {
  if (!["read", "write", "enable"].includes(field) || !Array.isArray(list) || !list.length) return invalid(`Invalid access.${field}.`);
  const patterns = Array.from(list, (pattern: unknown, index) => {
   if (typeof pattern !== "string" || !pattern.length || pattern.includes("\0") || (field === "enable" && !pattern.trim())) return invalid(`Invalid access.${field}[${index}].`);
   if (field !== "enable") {
    const body = pattern.startsWith("!") ? pattern.slice(1) : pattern;
    if (!body) return invalid(`Empty exclusion in access.${field}[${index}].`);
    validateWildcardSyntax(body, pattern, field);
    compile(body, field);
   }
   return pattern;
  });
  if (field !== "enable" && !patterns.some((pattern) => !pattern.startsWith("!"))) return invalid(`access.${field} requires a positive pattern.`);
  result[field] = Object.freeze(patterns);
 }
 return Object.freeze(result);
}

export function workerPrompt(task: string, policy: FilePolicy | undefined, tools: readonly string[], missing: readonly string[]): string {
 const briefing = policy
  ? `Read rules: ${policy.read ? JSON.stringify(policy.read) : "none"}\nWrite rules: ${policy.write ? JSON.stringify(policy.write) : "none"}\nRelative globs start at your working directory; exclusions win. These rules govern built-in file operations only.\nAdditional tools: ${tools.filter((name) => !["read","write","edit","grep","find","ls"].includes(name)).join(", ") || "none"}`
  : `Inherited access; no job-level file globs apply. Available parent tools: ${tools.join(", ") || "none"}.${missing.length ? ` Unavailable: ${missing.join(", ")}.` : ""}`;
 return `${briefing}\n\nDelegated task:\n${task}`;
}

export class ScopeDenied extends Error {}
type Operation = "read" | "write" | "edit" | "grep";

export function compileFilePolicy(policy: FilePolicy, cwd: string) {
 const [read, write] = fields.map((field) => {
  const rules = (policy[field] ?? []).map((glob) => {
   const exclude = glob.startsWith("!");
   let pattern = exclude ? glob.slice(1) : glob;
   validateWildcardSyntax(pattern, glob, field);
   if (!/[\\|]/.test(pattern) && !picomatch.scan(pattern, { nonegate: true }).isGlob) {
    pattern = normalize(pattern);
    if (pattern !== "/") pattern = pattern.replace(/\/$/, "");
   }
   if (isAbsolute(pattern)) {
    const regex = compile(pattern, field);
    return { exclude, match: (path: string) => regex.test(path) };
   }
   let anchor = cwd;
   while (pattern.startsWith("./") || pattern.startsWith("../")) {
    if (pattern.startsWith("../")) { anchor = dirname(anchor); pattern = pattern.slice(3); }
    else pattern = pattern.slice(2);
   }
   const regex = compile(pattern || ".", field);
   return { exclude, match: (path: string) => {
    const name = relative(anchor, path);
    return !isAbsolute(name) && name !== ".." && !name.startsWith("../") && regex.test(name || ".");
   } };
  });
  return (path: string) => rules.some((rule) => !rule.exclude && rule.match(path)) &&
   !rules.some((rule) => rule.exclude && rule.match(path));
 });
 const checkFile = async (operation: Operation, path: string, display = path): Promise<string> => {
  const permits = (operation === "read" || operation === "grep" ? read : write)!;
  const deny = () => { throw new ScopeDenied(`Cannot ${operation} ${JSON.stringify(display)}: outside this job’s file grants. Do not try to bypass this restriction; report blocked work in your result.`); };
  if (!permits(path)) deny();
  const target = await resolveFileTarget(path);
  if (!permits(target)) deny();
  return target;
 };
 return Object.assign(checkFile, {
  hasRead: Boolean(policy.read),
  allowsDiscoveredRead: (requested: string, canonical: string) => read!(requested) && read!(canonical),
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
