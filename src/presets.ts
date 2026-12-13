import type { WorkerType } from "./types.ts";
import { WORKER_TYPES } from "./types.ts";

export const MAX_ACTIVE_WORKERS = 3;

/**
 * Fixed tool allowlists per worker type. These are presets, not sandboxes:
 * they select which tools Pi declares/executes in the worker session.
 * `full` intentionally mirrors the brief listing: read/bash/edit/write/web*
 * plus codemode and MCP (through `mcp__*`); grep/find/ls are reachable via bash.
 */
export const PRESET_TOOLS: Record<WorkerType, readonly string[]> = {
	scout: ["read", "grep", "find", "ls"],
	research: ["read", "grep", "find", "ls", "websearch", "webfetch"],
	edit: ["read", "grep", "find", "ls", "write", "edit"],
	full: ["read", "bash", "edit", "write", "websearch", "webfetch", "codemode", "mcp__*"],
} as const;

export function isWorkerType(value: unknown): value is WorkerType {
	return typeof value === "string" && (WORKER_TYPES as readonly string[]).includes(value);
}

export function presetNeedsWebTools(type: WorkerType): boolean {
	return type === "research" || type === "full";
}

export interface WorkerCliSpec {
	type: WorkerType;
	cwd: string;
	agentDir: string;
	sessionDir?: string;
	sessionFile: string;
	webToolsEntry?: string;
	projectTrusted: boolean;
	offline?: boolean;
	thinking: string;
}

/**
 * CLI args for `pi --mode rpc` workers (the `--mode rpc`, `--provider`, and
 * `--model` flags are added by RpcClient; everything else goes here).
 * General extension discovery is disabled; only the explicitly resolved
 * web-tools entry (research/full) and Pi's bundled codemode/MCP (full) load.
 * This extension is never loaded in a worker, so workers cannot delegate.
 */
export function buildWorkerArgs(spec: WorkerCliSpec): string[] {
	const args: string[] = [
		"--no-extensions",
		"--session",
		spec.sessionFile,
		"--agent-dir",
		spec.agentDir,
	];
	if (spec.sessionDir) {
		args.push("--session-dir", spec.sessionDir);
	}
	if (spec.type === "full") {
		args.push("-e", "builtin:codemode", "-e", "builtin:mcp");
	} else {
		args.push("--no-mcp");
	}
	if (spec.webToolsEntry) {
		args.push("-e", spec.webToolsEntry);
	}
	args.push("--tools", PRESET_TOOLS[spec.type].join(","));
	args.push(spec.projectTrusted ? "--approve" : "--no-approve");
	if (spec.offline) {
		args.push("--offline");
	}
	args.push("--thinking", spec.thinking);
	return args;
}
