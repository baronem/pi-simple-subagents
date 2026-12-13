import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import type { ContextMode } from "./types.ts";

/**
 * The minimal SessionManager surface fork creation needs. The real
 * `SessionManager` from Pi satisfies this; tests may substitute fakes.
 */
export interface ForkSessionManager {
	getSessionFile(): string | undefined;
	getSessionId(): string;
	getHeader(): SessionHeader | null;
	getEntries(): SessionEntry[];
	appendSessionInfo(name: string): string;
	createBranchedSession(leafId: string): string | undefined;
}

export interface ForkDeps {
	createManager: (cwd: string, sessionDir: string, options: { parentSession: string }) => ForkSessionManager;
	openManager: (path: string, sessionDir: string) => ForkSessionManager;
}

export interface ForkRequest {
	cwd: string;
	sessionDir: string;
	parentSessionFile: string;
	name: string;
	context: ContextMode;
	/** Id of the `subagent start` tool call currently executing in the primary. */
	toolCallId: string;
	/** The primary's live active branch at dispatch. */
	branch: readonly SessionEntry[];
}

export interface CreatedFork {
	sessionFile: string;
	sessionId: string;
}

function isAssistantWithToolCalls(entry: SessionEntry): boolean {
	if (entry.type !== "message") return false;
	const message = (entry as { message?: { role?: string } }).message;
	if (!message || message.role !== "assistant") return false;
	const content = (message as { content?: unknown }).content;
	return Array.isArray(content) && content.some((part) => (part as { type?: string })?.type === "toolCall");
}

/**
 * The last safe entry to inherit: the entry just before the assistant
 * message that contains the still-running launch tool call, so the copied
 * history never includes that incomplete tool-call batch. Falls back to
 * walking back over trailing assistant tool-call messages when the launch
 * call itself is not found on the branch. Returns `undefined` when no safe
 * entry exists (caller should create an empty fork instead); the returned
 * `null` parent of a first entry is treated the same way.
 */
export function findSafeLeafBeforeToolCall(
	branch: readonly SessionEntry[],
	toolCallId: string,
): string | null | undefined {
	const index = branch.findIndex((entry) => {
		if (entry.type !== "message") return false;
		const message = (entry as { message?: { role?: string; content?: unknown } }).message;
		if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return false;
		return message.content.some(
			(part) => (part as { type?: string; id?: string })?.type === "toolCall" && (part as { id?: string }).id === toolCallId,
		);
	});
	if (index >= 0) {
		return branch[index].parentId;
	}
	for (let i = branch.length - 1; i >= 0; i--) {
		if (!isAssistantWithToolCalls(branch[i])) return branch[i].id;
	}
	return undefined;
}

/**
 * Pi does not flush a session that has no user/assistant message (a fresh
 * fork with only a name entry stays in memory). Write the public header +
 * entries as the initial JSONL with exclusive creation, so the child can
 * open the fork with `--session` before it writes anything.
 */
function writeInitialJsonl(filePath: string, header: SessionHeader | null, entries: SessionEntry[]): void {
	if (!header) throw new Error("New session manager has no header to write.");
	mkdirSync(dirname(filePath), { recursive: true });
	const lines = [header, ...entries].map((entry) => JSON.stringify(entry));
	writeFileSync(filePath, `${lines.join("\n")}\n`, { encoding: "utf8", flag: "wx" });
}

/**
 * Create the worker's own persistent session fork. Never calls
 * `ctx.fork()` (that would switch the primary session).
 */
export function createWorkerFork(deps: ForkDeps, request: ForkRequest): CreatedFork {
	const sessionName = `SUBAGENT: ${request.name}`;

	if (request.context === "inherit") {
		const safeLeaf = findSafeLeafBeforeToolCall(request.branch, request.toolCallId);
		if (safeLeaf) {
			const manager = deps.openManager(request.parentSessionFile, request.sessionDir);
			const sessionFile = manager.createBranchedSession(safeLeaf);
			if (!sessionFile) {
				throw new Error("Could not create an inherited worker fork from the primary session.");
			}
			manager.appendSessionInfo(sessionName);
			if (!existsSync(sessionFile)) {
				// Branched path had no conversation yet, so Pi deferred the write.
				writeInitialJsonl(sessionFile, manager.getHeader(), manager.getEntries());
			}
			return { sessionFile, sessionId: manager.getSessionId() };
		}
		// No safe entry to branch from: fall through to an empty fork.
	}

	const manager = deps.createManager(request.cwd, request.sessionDir, {
		parentSession: request.parentSessionFile,
	});
	manager.appendSessionInfo(sessionName);
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Could not determine the worker fork session file.");
	writeInitialJsonl(sessionFile, manager.getHeader(), manager.getEntries());
	return { sessionFile, sessionId: manager.getSessionId() };
}
