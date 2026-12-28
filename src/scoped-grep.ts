import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import {
	createGrepToolDefinition, DEFAULT_MAX_BYTES, formatSize, getAgentDir, truncateHead, truncateLine,
	type GrepToolDetails,
} from "@earendil-works/pi-coding-agent";
import { normalizeToolPath, resolveExistingTarget, ScopeDenied, type CheckFile } from "./file-scope.ts";

// Leave room below Linux's argv limit for the environment, options and pointers.
const BATCH_BYTES = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function ripgrep(): Promise<string> {
	const missing = () => new Error("ripgrep (rg) is not available in Pi’s bin directory or on PATH");
	const path = (process.env.PATH ?? "/usr/bin:/bin").split(delimiter);
	// Never let the model-selected search root influence executable lookup.
	for (const dir of [join(getAgentDir(), "bin"), ...path.filter(isAbsolute)]) {
		const candidate = join(dir, "rg");
		try {
			if (!(await stat(candidate)).isFile()) continue;
			await access(candidate, constants.X_OK);
			return candidate;
		} catch { /* try the next directory */ }
	}
	throw missing();
}

async function runRg(
	executable: string, args: string[], cwd: string, signal: AbortSignal | undefined,
	consume: (stdout: NodeJS.ReadableStream, stop: () => void) => Promise<void>,
): Promise<void> {
	signal?.throwIfAborted();
	const child = spawn(executable, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
	let stderr = "";
	let spawnError: NodeJS.ErrnoException | undefined;
	let limited = false;
	const kill = () => { child.kill("SIGKILL"); };
	const stop = () => { limited = true; kill(); };
	const closed = new Promise<number | null>((done) => child.once("close", done));
	child.on("error", (error) => { spawnError = error; });
	child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 8192) stderr += chunk.subarray(0, 8192 - stderr.length).toString(); });
	signal?.addEventListener("abort", kill, { once: true });
	try {
		await consume(child.stdout, stop);
		const code = await closed;
		signal?.throwIfAborted();
		if (spawnError) {
			if (spawnError.code === "E2BIG") throw spawnError;
			throw new Error(spawnError.code === "ENOENT" ? "ripgrep (rg) is not available in Pi’s bin directory or on PATH" : `Failed to run ripgrep: ${spawnError.message}`);
		}
		if ((!limited || code !== null) && code !== 0 && code !== 1) throw new Error(stderr.trim() || `ripgrep exited with code ${code}`);
	} finally {
		if (child.exitCode === null && child.signalCode === null) kill();
		await closed;
		signal?.removeEventListener("abort", kill);
	}
}

// Pull records on demand; readline would queue lines while its consumer waits.
async function* records(stdout: NodeJS.ReadableStream, separator: number, maxBytes: number): AsyncGenerator<Buffer> {
	let fragments: Buffer[] = [];
	let size = 0;
	for await (const chunk of stdout) {
		const buffer = chunk as Buffer;
		for (let start = 0; start < buffer.length;) {
			const end = buffer.indexOf(separator, start);
			const part = buffer.subarray(start, end < 0 ? buffer.length : end);
			size += part.length;
			if (size > maxBytes) throw new Error("Ripgrep emitted an oversized record.");
			if (end < 0) { fragments.push(part); break; }
			yield fragments.length ? Buffer.concat([...fragments, part], size) : part;
			fragments = [];
			size = 0;
			start = end + 1;
		}
	}
	if (size) throw new Error("Incomplete ripgrep record.");
}

function candidateName(record: Buffer): string | undefined {
	let name: string;
	try { name = utf8.decode(record).replace(/^\.\//, ""); }
	catch { return; } // cannot authorize this name losslessly
	if (!name || isAbsolute(name) || name.split("/").some((part) => !part || part === "." || part === "..")) {
		throw new Error("Invalid relative ripgrep candidate path.");
	}
	return name;
}

function decode(field: { text?: string; bytes?: string } | undefined): string {
	return field?.text ?? (field?.bytes ? Buffer.from(field.bytes, "base64").toString("utf8") : "");
}

export function scopedGrep(cwd: string, check: CheckFile, findRg = ripgrep): ReturnType<typeof createGrepToolDefinition> {
	const tool = createGrepToolDefinition(cwd);
	return {
		...tool,
		description: `${tool.description} This tool searches only files permitted by your read scope. Excluded files won’t appear in the results.`,
		async execute(_id, { pattern, path, glob, ignoreCase, literal, context, limit }, signal, _update, ctx) {
			const search = normalizeToolPath(path || ".", ctx?.cwd || cwd);
			const noMatches = () => ({ content: [{ type: "text" as const, text: "No matches found" }], details: undefined });
			if (!check.hasRead) return noMatches();
			const directory = await stat(search).then((info) => info.isDirectory(), () => {
				throw new Error(`Path not found: ${search}`);
			});
			const root = directory ? await resolveExistingTarget(search) : cwd;
			let target: string | undefined;
			if (!directory) {
				try {
					target = await check("grep", search);
					if (!(await stat(target)).isFile()) return noMatches();
				} catch (error) {
					if (error instanceof ScopeDenied || ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return noMatches();
					throw error;
				}
			}
			const executable = await findRg();
			const globArgs = glob ? ["--glob", glob.replace(/^(!?)(?:\.\/)+/, "$1")] : [];
			if (!directory && globArgs.length) {
				// rg ignores globs on explicit operands. Match the requested name via
				// rg's directory filter first, without reading any file contents.
				let matched = false;
				await runRg(executable, ["--no-config", "--files", "-0", "--hidden", "--no-ignore", "--follow", "--maxdepth", "1", ...globArgs, "--", "."], dirname(search), signal,
					async (stdout, stop) => {
						for await (const record of records(stdout, 0, BATCH_BYTES)) {
							if (candidateName(record) === basename(search)) { matched = true; stop(); break; }
						}
					});
				if (!matched) return noMatches();
			}

			const window = context && context > 0 ? Math.min(Math.floor(context), Number.MAX_SAFE_INTEGER) : 0;
			const maxMatches = Math.max(1, Math.floor(limit ?? 100));
			const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
			if (ignoreCase) args.push("--ignore-case");
			if (literal) args.push("--fixed-strings");
			if (window) args.push("--context", String(window));
			// Parallel rg can buffer each file before printing. It needn't collect
			// more than the call's limit plus the match that proves truncation.
			if (directory && Number.isSafeInteger(maxMatches + 1)) args.push("--max-count", String(maxMatches + 1));
			args.push("--", pattern);
			const lines: string[] = [];
			const state = { count: 0, bytes: 0, trailingEnd: 0, finalFile: "", done: false, moreMatches: false, linesTruncated: false };
			const searchBatch = async (operands: string[], stopDiscovery?: () => void): Promise<void> => {
				try {
					await runRg(executable, [...args, ...operands], root, signal, async (stdout, stop) => {
						// Cap even a single unusually large JSON event, before parsing it.
						for await (const line of records(stdout, 10, 16 * 1024 * 1024)) {
							const event = JSON.parse(line.toString("utf8"));
							if (state.done || (event.type !== "match" && event.type !== "context")) continue;
							const file = decode(event.data.path);
							const n: number = event.data.line_number;
							const match = event.type === "match";
							const limited = state.count >= maxMatches;
							const trailing = limited && file === state.finalFile && n <= state.trailingEnd;
							if (!limited || trailing) {
								const name = directory ? file.replace(/^\.\//, "") : basename(search);
								const trimmed = truncateLine(decode(event.data.lines).replace(/\r?\n?$/, ""));
								state.linesTruncated ||= trimmed.wasTruncated;
								const delim = match && !limited ? ":" : "-";
								const row = `${name}${delim}${n}${delim} ${trimmed.text}`;
								if (state.bytes - 1 <= DEFAULT_MAX_BYTES) lines.push(row);
								state.bytes += Buffer.byteLength(row) + 1;
							}
							if (match && !limited && ++state.count >= maxMatches) {
								state.finalFile = file;
								state.trailingEnd = n + window;
							}
							if (match && limited && !state.moreMatches) {
								state.moreMatches = true;
								// We may still need to collect trailing context from this batch.
								stopDiscovery?.();
							}
							if ((state.count && state.bytes - 1 > DEFAULT_MAX_BYTES) || (state.moreMatches && !(trailing && n < state.trailingEnd))) {
								state.done = true;
								stopDiscovery?.();
								stop();
								break;
							}
						}
					});
				} catch (error) {
					// Only a failed spawn is retried: it cannot have emitted results.
					if ((error as NodeJS.ErrnoException).code !== "E2BIG" || operands.length < 2) throw error;
					const mid = Math.floor(operands.length / 2);
					await searchBatch(operands.slice(0, mid), stopDiscovery);
					if (!state.done) await searchBatch(operands.slice(mid), stopDiscovery);
				}
				if (state.moreMatches) { state.done = true; stopDiscovery?.(); }
			};
			if (target) await searchBatch([target]);
			else {
				const argvBudget = BATCH_BYTES - args.reduce((sum, arg) => sum + Buffer.byteLength(arg) + 9, 0);
				let batch: string[] = [];
				let size = 0;
				let goal = 32;
				const flush = async (stopDiscovery?: () => void) => {
					await searchBatch(batch, stopDiscovery);
					batch = [];
					size = 0;
					goal = goal === 32 ? 256 : Infinity;
				};
				await runRg(executable, ["--no-config", "--files", "-0", "--hidden", "--no-follow", ...globArgs, "--", "."], root, signal,
					async (stdout, stop) => {
						// rg's no-follow walk yields regular files only. Search from the
						// canonical root, but enforce policy against both root spellings.
						for await (const record of records(stdout, 0, 64 * 1024)) {
							signal?.throwIfAborted();
							const name = candidateName(record);
							if (!name) continue;
							const canonical = join(root, name);
							if (!check.allowsDiscoveredRead(root === search ? canonical : join(search, name), canonical)) continue;
							const operand = `./${name}`;
							const cost = Buffer.byteLength(operand) + 9;
							if (batch.length && size + cost > argvBudget) await flush(stop);
							if (state.done) break;
							batch.push(operand);
							size += cost;
							if (batch.length >= goal) await flush(stop);
							if (state.done) break;
						}
					});
				if (!state.done && batch.length) await flush();
			}
			if (!state.count) return noMatches();
			const truncation = truncateHead(lines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
			const notices: string[] = [];
			const details: GrepToolDetails = {};
			if (state.moreMatches) {
				details.matchLimitReached = maxMatches;
				notices.push(`${maxMatches} matches limit reached. Use limit=${maxMatches * 2} for more, or refine pattern`);
			}
			if (truncation.truncated) {
				details.truncation = truncation;
				notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
			}
			if (state.linesTruncated) {
				details.linesTruncated = true;
				notices.push("Some lines truncated to 500 chars. Use read tool to see full lines");
			}
			return {
				content: [{ type: "text", text: truncation.content + (notices.length ? `\n\n[${notices.join(". ")}]` : "") }],
				details: notices.length ? details : undefined,
			};
		},
	};
}
