export const WORKER_TYPES = ["scout", "research", "edit", "full"] as const;
export type WorkerType = (typeof WORKER_TYPES)[number];

export const CONTEXT_MODES = ["fresh", "inherit"] as const;
export type ContextMode = (typeof CONTEXT_MODES)[number];

export const OUTCOMES = ["completed", "failed", "cancelled"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const ACTIVITY_PHASES = ["starting", "responding", "tool", "waiting", "stopping"] as const;
export type ActivityPhase = (typeof ACTIVITY_PHASES)[number];

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

export type ToolErrorCode =
	| "invalid_input"
	| "at_capacity"
	| "unknown_job"
	| "result_not_ready"
	| "inbox_unavailable";

/** A rejected tool action. Carries the stable code + message the model sees. */
export class ToolError extends Error {
	readonly code: ToolErrorCode;
	constructor(code: ToolErrorCode, message: string) {
		super(message);
		this.name = "ToolError";
		this.code = code;
	}
}

export interface ModelRef {
	provider: string;
	id: string;
}

export interface SelectedModel extends ModelRef {
	thinking: ThinkingLevel;
}

export interface ActivityInfo {
	phase: ActivityPhase;
	tool?: string;
	startedAt: string;
	elapsedSeconds: number;
}

export interface ActiveJobInfo {
	jobId: string;
	name: string;
	type: WorkerType;
	state: "running" | "cancelling";
	startedAt: string;
	elapsedSeconds: number;
	activity: ActivityInfo;
}

export interface InboxMessageRecord {
	name: string;
	outcome: Outcome;
	finishedAt: string;
	read: boolean;
	message: string;
}

export type FileRule = { readonly allowlist: readonly string[] } | { readonly denylist: readonly string[] };
export interface FilePolicy {
	readonly readScope?: FileRule;
	readonly writeScope?: FileRule;
}

export type StartJobInput = { name: string; task: string; type: WorkerType; context: ContextMode; filePolicy?: FilePolicy };

export type ParsedToolInput =
	| { action: "start"; jobs: StartJobInput[] }
	| { action: "status" }
	| { action: "result"; jobId: string }
	| { action: "cancel"; jobId: string };
