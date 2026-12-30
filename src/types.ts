export const MAX_ACTIVE_WORKERS = 5;
export const BASELINE_TOOLS = ["read","grep","find","ls","edit","write"] as const;

export const CONTEXT_MODES = ["fresh", "inherit"] as const;
export type ContextMode = (typeof CONTEXT_MODES)[number];

export const OUTCOMES = ["completed", "failed", "cancelled"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const ACTIVITY_PHASES = ["scheduled", "starting", "responding", "tool", "waiting", "stopping"] as const;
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
	model: string;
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

export interface FilePolicy { readonly read?: readonly string[]; readonly write?: readonly string[] }
export type Access = "inherit" | (FilePolicy & { readonly enable?: readonly string[] });
export type StartJobInput = { name: string; task: string; context: ContextMode; model: string; access: Access };

export type ParsedToolInput =
	| { action: "start"; jobs: StartJobInput[] }
	| { action: "status" }
	| { action: "result"; jobId: string }
	| { action: "cancel"; jobId: string };
